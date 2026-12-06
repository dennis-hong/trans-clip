//! "Sign in with ChatGPT" (OpenAI token sharing) for the OpenAI provider.
//!
//! Lets a user call the OpenAI Responses API with their ChatGPT plan instead of an
//! API key. The flow follows OpenAI's token-sharing docs for open-source, locally
//! hosted apps: authorization code + PKCE against `auth.openai.com`, with the
//! redirect landing on a one-shot listener on `127.0.0.1`. The first sign-in
//! registers a client (`dynamic_agent_client`); OpenAI returns the issued client id
//! in the callback, and refreshes must use it.

use std::sync::Mutex as StdMutex;
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use super::{AiError, AiErrorCode};

pub const RESOURCE: &str = "https://api.openai.com/v1";
const ISSUER: &str = "https://auth.openai.com";
const REGISTRATION_CLIENT_ID: &str = "dynamic_agent_client";
const AGENT_NAME: &str = "TransClip";
const TOKEN_SHARING_SCOPE: &str = "chatgpt.tokens.use.direct";
const CALLBACK_PATH: &str = "/auth/callback";

const CREDENTIAL_ACCOUNT: &str = "chatgpt-oauth";
const HOST_ID_ACCOUNT: &str = "chatgpt-agent-host-id";

/// Refresh this long before the access token expires.
const REFRESH_MARGIN_MS: i64 = 5 * 60 * 1000;
const LOGIN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const REVOKE_TIMEOUT: Duration = Duration::from_secs(5);

/// OAuth endpoints; tests point these at a local fake server.
#[derive(Debug, Clone)]
pub struct Endpoints {
    pub issuer: String,
    pub authorize_url: String,
    pub token_url: String,
    pub revoke_url: String,
    pub jwks_url: String,
}

impl Default for Endpoints {
    fn default() -> Self {
        Self {
            issuer: ISSUER.to_string(),
            authorize_url: format!("{ISSUER}/api/accounts/authorize"),
            token_url: format!("{ISSUER}/api/accounts/oauth/token"),
            revoke_url: format!("{ISSUER}/api/accounts/oauth/revoke"),
            jwks_url: format!("{ISSUER}/.well-known/jwks.json"),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Credential {
    pub access_token: String,
    pub refresh_token: String,
    /// Unix time in milliseconds.
    pub expires_at: i64,
    pub client_id: String,
    pub email: Option<String>,
    /// Set when OpenAI rejected the refresh token; signing in again reuses `client_id`.
    #[serde(default)]
    pub expired: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatGptStatus {
    pub signed_in: bool,
    pub expired: bool,
    pub email: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TokenResponse {
    access_token: String,
    refresh_token: String,
    id_token: Option<String>,
    expires_in: Option<i64>,
    scope: Option<String>,
}

#[derive(Debug)]
pub enum AuthError {
    /// OpenAI answered `invalid_grant` to a refresh: the user must sign in again.
    SignInExpired,
    Other(String),
}

impl std::fmt::Display for AuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SignInExpired => write!(
                f,
                "ChatGPT 로그인이 만료되었습니다. 설정에서 다시 로그인해 주세요."
            ),
            Self::Other(message) => write!(f, "{message}"),
        }
    }
}

pub struct Pkce {
    pub verifier: String,
    pub challenge: String,
}

impl Pkce {
    pub fn generate() -> Self {
        Self::from_verifier(random_value())
    }

    pub fn from_verifier(verifier: String) -> Self {
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        Self {
            verifier,
            challenge,
        }
    }
}

fn random_value() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn form_body(pairs: &[(&str, &str)]) -> String {
    pairs
        .iter()
        .map(|(key, value)| {
            format!(
                "{}={}",
                urlencoding::encode(key),
                urlencoding::encode(value)
            )
        })
        .collect::<Vec<_>>()
        .join("&")
}

pub struct AuthorizeParams<'a> {
    pub redirect_uri: &'a str,
    pub pkce: &'a Pkce,
    pub state: &'a str,
    pub nonce: &'a str,
    pub host_id: &'a str,
    /// Client issued by an earlier sign-in that is being reconnected.
    pub saved_client_id: Option<&'a str>,
    pub login_hint: Option<&'a str>,
}

pub fn authorize_url(endpoints: &Endpoints, params: &AuthorizeParams<'_>) -> String {
    let scope =
        format!("openid profile email offline_access resource.invoke {TOKEN_SHARING_SCOPE}");
    let mut pairs: Vec<(&str, &str)> = vec![(
        "client_id",
        params.saved_client_id.unwrap_or(REGISTRATION_CLIENT_ID),
    )];
    if params.saved_client_id.is_none() {
        pairs.push(("agent_name_hint", AGENT_NAME));
    }
    pairs.push(("ext_agent_host_id", params.host_id));
    if let Some(hint) = params.login_hint {
        pairs.push(("login_hint", hint));
    }
    pairs.extend([
        ("response_type", "code"),
        ("redirect_uri", params.redirect_uri),
        ("scope", scope.as_str()),
        ("resource", RESOURCE),
        ("state", params.state),
        ("nonce", params.nonce),
        ("code_challenge_method", "S256"),
        ("code_challenge", params.pkce.challenge.as_str()),
    ]);
    format!("{}?{}", endpoints.authorize_url, form_body(&pairs))
}

#[derive(Debug, PartialEq)]
pub enum CallbackOutcome {
    /// Not the callback path (e.g. a favicon request); keep waiting.
    Ignore,
    Code {
        code: String,
        client_id: Option<String>,
    },
    Failed {
        message: String,
        cancelled: bool,
    },
}

/// Interprets the request target of one HTTP request to the loopback listener.
pub fn parse_callback(target: &str, expected_state: &str) -> CallbackOutcome {
    let Ok(url) = reqwest::Url::parse(&format!("http://127.0.0.1{target}")) else {
        return CallbackOutcome::Ignore;
    };
    if url.path() != CALLBACK_PATH {
        return CallbackOutcome::Ignore;
    }
    let param = |name: &str| {
        url.query_pairs()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
    };
    let state_matches = param("state").as_deref() == Some(expected_state);

    if let Some(error) = param("error") {
        let cancelled = state_matches && error == "access_denied";
        let message = if cancelled {
            "ChatGPT 로그인이 취소되었습니다.".to_string()
        } else {
            param("error_description").unwrap_or(error)
        };
        return CallbackOutcome::Failed { message, cancelled };
    }

    match param("code") {
        Some(code) if state_matches => CallbackOutcome::Code {
            code,
            client_id: param("client_id").filter(|id| !id.is_empty()),
        },
        Some(_) => CallbackOutcome::Failed {
            message: "로그인 응답의 state 값이 일치하지 않습니다. 다시 시도해 주세요.".to_string(),
            cancelled: false,
        },
        None => CallbackOutcome::Failed {
            message: "로그인 응답에 인증 코드가 없습니다. 다시 시도해 주세요.".to_string(),
            cancelled: false,
        },
    }
}

pub fn needs_refresh(credential: &Credential, now: i64) -> bool {
    credential.expires_at - now <= REFRESH_MARGIN_MS
}

fn credential_from_tokens(
    tokens: TokenResponse,
    client_id: String,
    email: Option<String>,
    now: i64,
) -> Credential {
    Credential {
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expires_at: now + tokens.expires_in.unwrap_or(3600) * 1000,
        client_id,
        email,
        expired: false,
    }
}

async fn post_form(
    http: &reqwest::Client,
    url: &str,
    pairs: &[(&str, &str)],
) -> Result<reqwest::Response, AuthError> {
    http.post(url)
        .header("content-type", "application/x-www-form-urlencoded")
        .body(form_body(pairs))
        .send()
        .await
        .map_err(|err| AuthError::Other(format!("네트워크 오류: {err}")))
}

async fn exchange_code(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    code: &str,
    client_id: &str,
    redirect_uri: &str,
    pkce: &Pkce,
) -> Result<TokenResponse, AuthError> {
    let response = post_form(
        http,
        &endpoints.token_url,
        &[
            ("grant_type", "authorization_code"),
            ("client_id", client_id),
            ("code", code),
            ("code_verifier", &pkce.verifier),
            ("redirect_uri", redirect_uri),
            ("resource", RESOURCE),
        ],
    )
    .await?;
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(AuthError::Other(format!(
            "토큰 발급에 실패했습니다 ({}): {}",
            status.as_u16(),
            body.chars().take(300).collect::<String>()
        )));
    }
    serde_json::from_str(&body)
        .map_err(|err| AuthError::Other(format!("토큰 응답을 해석하지 못했습니다: {err}")))
}

pub async fn refresh(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    credential: &Credential,
) -> Result<Credential, AuthError> {
    let response = post_form(
        http,
        &endpoints.token_url,
        &[
            ("grant_type", "refresh_token"),
            ("client_id", &credential.client_id),
            ("refresh_token", &credential.refresh_token),
            ("resource", RESOURCE),
        ],
    )
    .await?;
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    if !status.is_success() {
        let invalid_grant = serde_json::from_str::<serde_json::Value>(&body)
            .ok()
            .is_some_and(|value| value["error"] == "invalid_grant");
        if invalid_grant {
            return Err(AuthError::SignInExpired);
        }
        return Err(AuthError::Other(format!(
            "토큰 갱신에 실패했습니다 ({})",
            status.as_u16()
        )));
    }
    let tokens: TokenResponse = serde_json::from_str(&body)
        .map_err(|err| AuthError::Other(format!("토큰 응답을 해석하지 못했습니다: {err}")))?;
    Ok(credential_from_tokens(
        tokens,
        credential.client_id.clone(),
        credential.email.clone(),
        now_ms(),
    ))
}

#[derive(Debug, Deserialize)]
struct IdTokenClaims {
    sub: String,
    nonce: Option<String>,
    email: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Jwks {
    keys: Vec<Jwk>,
}

#[derive(Debug, Deserialize)]
struct Jwk {
    kid: Option<String>,
    kty: String,
    n: Option<String>,
    e: Option<String>,
}

/// Verifies the ID token (RS256, issuer, audience, nonce, subject) and returns the email.
async fn verify_id_token(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    token: &str,
    client_id: &str,
    nonce: &str,
) -> Result<Option<String>, AuthError> {
    use jsonwebtoken::{decode, decode_header, Algorithm, DecodingKey, Validation};

    let invalid = |detail: String| {
        AuthError::Other(format!(
            "ChatGPT 로그인 ID 토큰이 올바르지 않습니다: {detail}"
        ))
    };

    let header = decode_header(token).map_err(|err| invalid(err.to_string()))?;
    if header.alg != Algorithm::RS256 {
        return Err(invalid(format!("unexpected algorithm {:?}", header.alg)));
    }
    let jwks: Jwks = http
        .get(&endpoints.jwks_url)
        .send()
        .await
        .map_err(|err| invalid(err.to_string()))?
        .json()
        .await
        .map_err(|err| invalid(err.to_string()))?;
    let key = jwks
        .keys
        .iter()
        .filter(|key| key.kty == "RSA")
        .find(|key| header.kid.is_none() || key.kid == header.kid)
        .ok_or_else(|| invalid("signing key not found".to_string()))?;
    let (Some(n), Some(e)) = (&key.n, &key.e) else {
        return Err(invalid("signing key is incomplete".to_string()));
    };
    let decoding_key =
        DecodingKey::from_rsa_components(n, e).map_err(|err| invalid(err.to_string()))?;

    let mut validation = Validation::new(Algorithm::RS256);
    validation.set_issuer(&[endpoints.issuer.as_str()]);
    validation.set_audience(&[client_id]);
    validation.set_required_spec_claims(&["exp", "iss", "aud", "sub"]);
    let claims = decode::<IdTokenClaims>(token, &decoding_key, &validation)
        .map_err(|err| invalid(err.to_string()))?
        .claims;

    if claims.sub.trim().is_empty() {
        return Err(invalid("subject is missing".to_string()));
    }
    if claims.nonce.as_deref() != Some(nonce) {
        return Err(invalid("nonce does not match this sign-in".to_string()));
    }
    Ok(claims.email)
}

// ---------------------------------------------------------------------------
// Keychain storage
// ---------------------------------------------------------------------------

pub fn load_credential() -> Result<Option<Credential>, String> {
    match crate::keychain::get_ai_api_key(CREDENTIAL_ACCOUNT)? {
        Some(json) => serde_json::from_str(&json)
            .map(Some)
            .map_err(|err| format!("Stored ChatGPT credential is unreadable: {err}")),
        None => Ok(None),
    }
}

fn store_credential(credential: &Credential) -> Result<(), String> {
    let json = serde_json::to_string(credential).map_err(|err| err.to_string())?;
    crate::keychain::store_ai_api_key(CREDENTIAL_ACCOUNT, &json)
}

fn host_id() -> Result<String, String> {
    if let Some(id) = crate::keychain::get_ai_api_key(HOST_ID_ACCOUNT)? {
        return Ok(id);
    }
    let id = format!("urn:uuid:{}", uuid::Uuid::new_v4());
    crate::keychain::store_ai_api_key(HOST_ID_ACCOUNT, &id)?;
    Ok(id)
}

pub fn status() -> Result<ChatGptStatus, String> {
    Ok(match load_credential()? {
        Some(credential) => ChatGptStatus {
            signed_in: !credential.expired,
            expired: credential.expired,
            email: credential.email,
        },
        None => ChatGptStatus {
            signed_in: false,
            expired: false,
            email: None,
        },
    })
}

// ---------------------------------------------------------------------------
// Access tokens for requests
// ---------------------------------------------------------------------------

static REFRESH_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Returns a usable access token, refreshing it first when it is about to expire.
pub async fn access_token(http: &reqwest::Client) -> Result<String, AiError> {
    let _guard = REFRESH_LOCK.lock().await;
    let missing = || {
        AiError::new(
            AiErrorCode::MissingApiKey,
            "ChatGPT 로그인이 필요합니다. 설정 > Provider 연결에서 OpenAI를 'ChatGPT 로그인'으로 로그인해 주세요.",
        )
    };
    let credential = load_credential()
        .map_err(|err| AiError::new(AiErrorCode::ProviderError, err))?
        .ok_or_else(missing)?;
    if credential.expired {
        return Err(AiError::new(
            AiErrorCode::InvalidApiKey,
            AuthError::SignInExpired.to_string(),
        ));
    }
    let now = now_ms();
    if !needs_refresh(&credential, now) {
        return Ok(credential.access_token);
    }

    match refresh(http, &Endpoints::default(), &credential).await {
        Ok(fresh) => {
            store_credential(&fresh)
                .map_err(|err| AiError::new(AiErrorCode::ProviderError, err))?;
            Ok(fresh.access_token)
        }
        Err(AuthError::SignInExpired) => {
            let expired = Credential {
                expired: true,
                ..credential
            };
            if let Err(err) = store_credential(&expired) {
                log::warn!("Failed to mark ChatGPT credential as expired: {err}");
            }
            Err(AiError::new(
                AiErrorCode::InvalidApiKey,
                AuthError::SignInExpired.to_string(),
            ))
        }
        // A transient refresh failure: keep using the current token while it still works.
        Err(err) if credential.expires_at > now => {
            log::warn!("ChatGPT token refresh failed, using current token: {err}");
            Ok(credential.access_token)
        }
        Err(err) => Err(AiError::new(AiErrorCode::NetworkError, err.to_string())),
    }
}

// ---------------------------------------------------------------------------
// Sign in / sign out
// ---------------------------------------------------------------------------

static LOGIN_TASK: StdMutex<Option<tokio::task::AbortHandle>> = StdMutex::new(None);

/// Runs the browser sign-in. A new sign-in replaces one that is still waiting.
pub async fn login(http: reqwest::Client) -> Result<ChatGptStatus, String> {
    let task = tokio::spawn(run_login(http));
    if let Ok(mut slot) = LOGIN_TASK.lock() {
        if let Some(previous) = slot.replace(task.abort_handle()) {
            previous.abort();
        }
    }
    match task.await {
        Ok(result) => result,
        Err(err) if err.is_cancelled() => Err("ChatGPT 로그인이 취소되었습니다.".to_string()),
        Err(err) => Err(format!("로그인 작업이 실패했습니다: {err}")),
    }
}

/// Aborts a sign-in that is waiting for the browser.
pub fn cancel_login() {
    if let Ok(mut slot) = LOGIN_TASK.lock() {
        if let Some(task) = slot.take() {
            task.abort();
        }
    }
}

async fn run_login(http: reqwest::Client) -> Result<ChatGptStatus, String> {
    let endpoints = Endpoints::default();
    let host_id = host_id()?;
    // Reconnect an expired sign-in with its own client; otherwise register a new one.
    let reconnect = load_credential()?.filter(|credential| credential.expired);
    let saved_client_id = reconnect.as_ref().map(|c| c.client_id.clone());
    let login_hint = reconnect.as_ref().and_then(|c| c.email.clone());

    let pkce = Pkce::generate();
    let state = random_value();
    let nonce = random_value();

    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|err| format!("로그인 콜백 포트를 열지 못했습니다: {err}"))?;
    let port = listener
        .local_addr()
        .map_err(|err| format!("로그인 콜백 포트를 확인하지 못했습니다: {err}"))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}{CALLBACK_PATH}");

    let url = authorize_url(
        &endpoints,
        &AuthorizeParams {
            redirect_uri: &redirect_uri,
            pkce: &pkce,
            state: &state,
            nonce: &nonce,
            host_id: &host_id,
            saved_client_id: saved_client_id.as_deref(),
            login_hint: login_hint.as_deref(),
        },
    );
    open::that(&url).map_err(|err| format!("브라우저를 열지 못했습니다: {err}"))?;
    log::info!("ChatGPT sign-in started; waiting for callback on port {port}");

    let (code, returned_client_id, mut socket) =
        tokio::time::timeout(LOGIN_TIMEOUT, wait_for_callback(&listener, &state))
            .await
            .map_err(|_| "로그인 대기 시간이 지났습니다. 다시 시도해 주세요.".to_string())??;

    let result = finish_login(
        &http,
        &endpoints,
        FinishParams {
            code: &code,
            returned_client_id,
            saved_client_id,
            redirect_uri: &redirect_uri,
            pkce: &pkce,
            nonce: &nonce,
        },
    )
    .await;

    let page = match &result {
        Ok(_) => callback_page(
            "로그인 완료",
            "TransClip에 ChatGPT 계정이 연결되었습니다. 이 창을 닫아도 됩니다.",
        ),
        Err(message) => callback_page("로그인 실패", message),
    };
    respond(&mut socket, if result.is_ok() { 200 } else { 400 }, &page).await;
    result
}

struct FinishParams<'a> {
    code: &'a str,
    returned_client_id: Option<String>,
    saved_client_id: Option<String>,
    redirect_uri: &'a str,
    pkce: &'a Pkce,
    nonce: &'a str,
}

async fn finish_login(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    params: FinishParams<'_>,
) -> Result<ChatGptStatus, String> {
    if let (Some(saved), Some(returned)) = (&params.saved_client_id, &params.returned_client_id) {
        if saved != returned {
            return Err(
                "이전과 다른 ChatGPT 연결이 반환되었습니다. 로그아웃한 뒤 다시 로그인해 주세요."
                    .to_string(),
            );
        }
    }
    let client_id = params
        .saved_client_id
        .or(params.returned_client_id)
        .ok_or_else(|| "로그인 응답에 client ID가 없습니다. 다시 시도해 주세요.".to_string())?;

    let tokens = exchange_code(
        http,
        endpoints,
        params.code,
        &client_id,
        params.redirect_uri,
        params.pkce,
    )
    .await
    .map_err(|err| err.to_string())?;

    let scopes = tokens.scope.clone().unwrap_or_default();
    if !scopes
        .split_whitespace()
        .any(|scope| scope == TOKEN_SHARING_SCOPE)
    {
        return Err(
            "ChatGPT 플랜 사용(token sharing)이 허용되지 않았습니다. 다시 로그인해 동의하거나 API 키 방식을 사용해 주세요."
                .to_string(),
        );
    }
    let id_token = tokens
        .id_token
        .clone()
        .ok_or_else(|| "로그인 응답에 ID 토큰이 없습니다.".to_string())?;
    let email = verify_id_token(http, endpoints, &id_token, &client_id, params.nonce)
        .await
        .map_err(|err| err.to_string())?;

    let credential = credential_from_tokens(tokens, client_id, email, now_ms());
    store_credential(&credential)?;
    log::info!("ChatGPT sign-in completed");
    Ok(ChatGptStatus {
        signed_in: true,
        expired: false,
        email: credential.email,
    })
}

async fn wait_for_callback(
    listener: &TcpListener,
    state: &str,
) -> Result<(String, Option<String>, TcpStream), String> {
    loop {
        let (mut socket, _) = listener
            .accept()
            .await
            .map_err(|err| format!("로그인 콜백을 받지 못했습니다: {err}"))?;
        let Some(target) = read_request_target(&mut socket).await else {
            continue;
        };
        match parse_callback(&target, state) {
            CallbackOutcome::Ignore => respond(&mut socket, 404, "Not found").await,
            CallbackOutcome::Code { code, client_id } => return Ok((code, client_id, socket)),
            CallbackOutcome::Failed { message, .. } => {
                respond(&mut socket, 400, &callback_page("로그인 실패", &message)).await;
                return Err(message);
            }
        }
    }
}

/// Reads the request head and returns the request target (path + query).
async fn read_request_target(socket: &mut TcpStream) -> Option<String> {
    let mut head = Vec::new();
    let mut buf = [0u8; 2048];
    while !head.windows(4).any(|window| window == b"\r\n\r\n") && head.len() < 16 * 1024 {
        let n = socket.read(&mut buf).await.ok()?;
        if n == 0 {
            break;
        }
        head.extend_from_slice(&buf[..n]);
    }
    let head = String::from_utf8_lossy(&head);
    let mut parts = head.lines().next()?.split_whitespace();
    match (parts.next(), parts.next()) {
        (Some("GET"), Some(target)) => Some(target.to_string()),
        _ => None,
    }
}

async fn respond(socket: &mut TcpStream, status: u16, body: &str) {
    let reason = match status {
        200 => "OK",
        404 => "Not Found",
        _ => "Bad Request",
    };
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = socket.write_all(response.as_bytes()).await;
    let _ = socket.shutdown().await;
}

fn html_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn callback_page(title: &str, message: &str) -> String {
    format!(
        "<!doctype html><html lang=\"ko\"><head><meta charset=\"utf-8\"><title>TransClip · {title}</title>\
<style>body{{font-family:-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;color:#1d1d1f}}main{{text-align:center}}</style>\
</head><body><main><h1>{title}</h1><p>{}</p></main></body></html>",
        html_escape(message),
        title = html_escape(title),
    )
}

/// Signs out: revokes the refresh token (best effort) and forgets the credential.
pub async fn logout(http: &reqwest::Client) -> Result<(), String> {
    cancel_login();
    if let Some(credential) = load_credential()? {
        let endpoints = Endpoints::default();
        let pairs = [
            ("token", credential.refresh_token.as_str()),
            ("token_type_hint", "refresh_token"),
            ("client_id", credential.client_id.as_str()),
        ];
        let revoke = post_form(http, &endpoints.revoke_url, &pairs);
        match tokio::time::timeout(REVOKE_TIMEOUT, revoke).await {
            Ok(Ok(response)) if response.status().is_success() => {}
            Ok(Ok(response)) => log::warn!("ChatGPT token revoke returned {}", response.status()),
            Ok(Err(err)) => log::warn!("ChatGPT token revoke failed: {err}"),
            Err(_) => log::warn!("ChatGPT token revoke timed out"),
        }
    }
    crate::keychain::delete_ai_api_key(CREDENTIAL_ACCOUNT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::test_support::{http_response, one_shot_server};

    fn query_param(url: &str, name: &str) -> Option<String> {
        reqwest::Url::parse(url)
            .unwrap()
            .query_pairs()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
    }

    #[test]
    fn pkce_challenge_matches_rfc_7636_example() {
        let pkce = Pkce::from_verifier("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk".to_string());
        assert_eq!(
            pkce.challenge,
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn first_sign_in_registers_a_client() {
        let pkce = Pkce::from_verifier("verifier".to_string());
        let url = authorize_url(
            &Endpoints::default(),
            &AuthorizeParams {
                redirect_uri: "http://127.0.0.1:5555/auth/callback",
                pkce: &pkce,
                state: "st",
                nonce: "nc",
                host_id: "urn:uuid:host",
                saved_client_id: None,
                login_hint: None,
            },
        );
        assert!(url.starts_with("https://auth.openai.com/api/accounts/authorize?"));
        assert_eq!(
            query_param(&url, "client_id").as_deref(),
            Some("dynamic_agent_client")
        );
        assert_eq!(
            query_param(&url, "agent_name_hint").as_deref(),
            Some("TransClip")
        );
        assert_eq!(
            query_param(&url, "ext_agent_host_id").as_deref(),
            Some("urn:uuid:host")
        );
        assert_eq!(
            query_param(&url, "redirect_uri").as_deref(),
            Some("http://127.0.0.1:5555/auth/callback")
        );
        assert_eq!(
            query_param(&url, "scope").as_deref(),
            Some("openid profile email offline_access resource.invoke chatgpt.tokens.use.direct")
        );
        assert_eq!(query_param(&url, "resource").as_deref(), Some(RESOURCE));
        assert_eq!(
            query_param(&url, "code_challenge_method").as_deref(),
            Some("S256")
        );
        assert_eq!(
            query_param(&url, "code_challenge"),
            Some(pkce.challenge.clone())
        );
        assert_eq!(query_param(&url, "login_hint"), None);
    }

    #[test]
    fn reconnect_reuses_the_issued_client() {
        let pkce = Pkce::from_verifier("verifier".to_string());
        let url = authorize_url(
            &Endpoints::default(),
            &AuthorizeParams {
                redirect_uri: "http://127.0.0.1:5555/auth/callback",
                pkce: &pkce,
                state: "st",
                nonce: "nc",
                host_id: "urn:uuid:host",
                saved_client_id: Some("oaiapp_123"),
                login_hint: Some("me@example.com"),
            },
        );
        assert_eq!(
            query_param(&url, "client_id").as_deref(),
            Some("oaiapp_123")
        );
        assert_eq!(query_param(&url, "agent_name_hint"), None);
        assert_eq!(
            query_param(&url, "login_hint").as_deref(),
            Some("me@example.com")
        );
    }

    #[test]
    fn parses_callback_outcomes() {
        assert_eq!(
            parse_callback("/favicon.ico", "st"),
            CallbackOutcome::Ignore
        );
        assert_eq!(
            parse_callback("/auth/callback?code=abc&state=st&client_id=oaiapp_1", "st"),
            CallbackOutcome::Code {
                code: "abc".to_string(),
                client_id: Some("oaiapp_1".to_string()),
            }
        );
        assert!(matches!(
            parse_callback("/auth/callback?code=abc&state=other", "st"),
            CallbackOutcome::Failed {
                cancelled: false,
                ..
            }
        ));
        assert!(matches!(
            parse_callback("/auth/callback?error=access_denied&state=st", "st"),
            CallbackOutcome::Failed {
                cancelled: true,
                ..
            }
        ));
        assert!(matches!(
            parse_callback("/auth/callback?state=st", "st"),
            CallbackOutcome::Failed {
                cancelled: false,
                ..
            }
        ));
    }

    fn credential(expires_at: i64) -> Credential {
        Credential {
            access_token: "old-access".to_string(),
            refresh_token: "old-refresh".to_string(),
            expires_at,
            client_id: "oaiapp_1".to_string(),
            email: Some("me@example.com".to_string()),
            expired: false,
        }
    }

    #[test]
    fn refreshes_shortly_before_expiry() {
        let now = 1_000_000_000;
        assert!(!needs_refresh(&credential(now + 30 * 60 * 1000), now));
        assert!(needs_refresh(&credential(now + 60 * 1000), now));
        assert!(needs_refresh(&credential(now - 1), now));
    }

    fn test_endpoints(base: &str) -> Endpoints {
        Endpoints {
            issuer: base.to_string(),
            authorize_url: format!("{base}/authorize"),
            token_url: format!("{base}/token"),
            revoke_url: format!("{base}/revoke"),
            jwks_url: format!("{base}/jwks"),
        }
    }

    #[tokio::test]
    async fn refresh_sends_issued_client_and_rotates_tokens() {
        let body = r#"{"access_token":"new-access","refresh_token":"new-refresh","expires_in":3600,"scope":"chatgpt.tokens.use.direct"}"#;
        let (base, server) = one_shot_server(http_response("application/json", body)).await;
        let fresh = refresh(
            &reqwest::Client::new(),
            &test_endpoints(&base),
            &credential(0),
        )
        .await
        .expect("refresh should succeed");
        let received = server.await.unwrap();

        assert!(received.starts_with("POST /token "), "{received}");
        assert!(received.contains("grant_type=refresh_token"), "{received}");
        assert!(received.contains("client_id=oaiapp_1"), "{received}");
        assert!(received.contains("refresh_token=old-refresh"), "{received}");
        assert!(
            received.contains("resource=https%3A%2F%2Fapi.openai.com%2Fv1"),
            "{received}"
        );
        assert_eq!(fresh.access_token, "new-access");
        assert_eq!(fresh.refresh_token, "new-refresh");
        assert_eq!(fresh.client_id, "oaiapp_1");
        assert_eq!(fresh.email.as_deref(), Some("me@example.com"));
        assert!(fresh.expires_at > now_ms() + 50 * 60 * 1000);
    }

    #[tokio::test]
    async fn refresh_reports_invalid_grant_as_expired_sign_in() {
        let body = r#"{"error":"invalid_grant"}"#;
        let response = format!(
            "HTTP/1.1 400 Bad Request\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        );
        let (base, server) = one_shot_server(response).await;
        let result = refresh(
            &reqwest::Client::new(),
            &test_endpoints(&base),
            &credential(0),
        )
        .await;
        server.await.unwrap();
        assert!(matches!(result, Err(AuthError::SignInExpired)));
    }

    #[test]
    fn credential_round_trips_through_json() {
        let original = credential(42);
        let json = serde_json::to_string(&original).unwrap();
        assert_eq!(serde_json::from_str::<Credential>(&json).unwrap(), original);
        // Older entries without the `expired` flag still load.
        let legacy = json.replace(",\"expired\":false", "");
        assert!(!serde_json::from_str::<Credential>(&legacy).unwrap().expired);
    }
}
