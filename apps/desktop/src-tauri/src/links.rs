//! Which URLs a window may show, and which links may be handed to the browser.
//!
//! Notes contain links typed or pasted by the user, and in phase 4 by other people. A window
//! never navigates away from the app (that page would get the app's IPC), and only web and
//! mail links are passed to the OS, so a `javascript:`, `file:` or custom-scheme link does
//! nothing.

use tauri::Url;

const MAX_LINK_LEN: usize = 2048;

/// The app's own pages: `http://tauri.localhost` (Windows), `tauri://localhost` (macOS), the
/// Vite dev server in development, and the blank page a new webview starts on.
pub fn is_app_page(url: &Url, dev: bool) -> bool {
    match (url.scheme(), url.host_str(), url.port()) {
        ("about", _, _) => url.as_str() == "about:blank",
        ("http" | "https", Some("tauri.localhost"), None) => true,
        ("tauri", Some("localhost"), None) => true,
        ("http", Some("localhost"), Some(1420)) => dev,
        _ => false,
    }
}

/// A link the browser or mail app may open: http(s) with a host, or mailto.
pub fn external_link(raw: &str) -> Option<Url> {
    if raw.len() > MAX_LINK_LEN {
        return None;
    }
    let url = Url::parse(raw.trim()).ok()?;
    match url.scheme() {
        "http" | "https" if url.host_str().is_some_and(|h| !h.is_empty()) => Some(url),
        "mailto" if is_plain_mail_link(raw.trim(), &url) => Some(url),
        _ => None,
    }
}

/// Windows passes a mailto: link to the mail app on its command line, and the `url` crate
/// leaves quotes, spaces and backslashes in it unescaped. Check the text as typed (the parser
/// only drops tabs and newlines, it adds nothing). Only the fields every mail app understands.
fn is_plain_mail_link(typed: &str, url: &Url) -> bool {
    let unsafe_char = |c: char| c.is_whitespace() || c.is_control() || matches!(c, '"' | '\'' | '\\' | '<' | '>' | '`' | '^' | '|' | '{' | '}');
    !typed.chars().any(unsafe_char)
        && url.query_pairs().all(|(k, _)| matches!(k.to_ascii_lowercase().as_str(), "to" | "cc" | "bcc" | "subject" | "body"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn opens_only_web_and_mail_links() {
        for ok in ["https://example.com/a?b=c#d", "http://vi.wikipedia.org/wiki/Hà_Nội", "mailto:ai@example.com", " https://x.y "] {
            assert!(external_link(ok).is_some(), "{ok}");
        }
        for bad in [
            "javascript:alert(1)",
            "JavaScript:alert(1)",
            "file:///C:/Windows/System32/calc.exe",
            "ms-settings:",
            "data:text/html,<script>1</script>",
            "vbscript:x",
            "\\\\server\\share",
            "C:\\Windows",
            "https://",
            "example.com",
            "",
        ] {
            assert!(external_link(bad).is_none(), "{bad}");
        }
        assert!(external_link(&format!("https://x.y/{}", "a".repeat(MAX_LINK_LEN))).is_none());
    }

    #[test]
    fn mail_links_cannot_smuggle_arguments_to_the_mail_app() {
        // The `url` crate leaves a mailto: body unescaped, and Windows hands it to the mail
        // app's command line: quotes, spaces and backslashes there could add arguments.
        for ok in ["mailto:ai@example.com", "mailto:a@x.y,b@x.y?cc=c@x.y&subject=Ch%C3%A0o&body=d%C3%B2ng%201"] {
            assert!(external_link(ok).is_some(), "{ok}");
        }
        for bad in [
            "mailto:a@b.c\" /x \"y",
            "mailto:a@b.c /safe",
            "mailto:a@b.c\\x",
            "mailto:a@b.c?attach=C:%5CWindows%5Cwin.ini",
            "mailto:a@b.c?subject=x&attachment=y",
            "mailto:a@b.c<x>",
            "mailto:a@b.c\tx",
        ] {
            assert!(external_link(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn windows_stay_on_the_app_pages() {
        assert!(is_app_page(&u("http://tauri.localhost/index.html?doc=a"), false));
        assert!(is_app_page(&u("tauri://localhost/index.html"), false));
        assert!(is_app_page(&u("about:blank"), false));
        assert!(is_app_page(&u("http://localhost:1420/index.html"), true));
        assert!(!is_app_page(&u("http://localhost:1420/index.html"), false), "dev server only in dev");
        for bad in [
            "https://example.com/",
            "http://tauri.localhost.evil.com/",
            "http://tauri.localhost:8080/",
            "http://localhost:1421/",
            "file:///C:/",
            "about:srcdoc",
        ] {
            assert!(!is_app_page(&u(bad), true), "{bad}");
        }
    }
}
