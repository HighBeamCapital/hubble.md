//! Adds the HTML App runtime to artifacts as they are served, the way desktop's
//! `injectHtmlAppRuntime` does (apps/desktop/electron/main.ts). Artifacts are
//! authored without these tags (docs/adr/0007).
//!
//! Std only: `rustc --edition 2021 --test src/html_runtime.rs`.

/// The sources to inject.
pub struct Runtime<'a> {
    pub theme: &'a str,
    pub hubble: &'a str,
    pub tailwind: &'a str,
    pub alpine: &'a str,
}

fn script(name: &str, source: &str) -> String {
    format!("<script data-hubble-injected=\"{name}\">\n{source}\n</script>")
}

/// Where the first `</tag>` starts, ignoring case and space before `>`.
fn close_tag(html: &str, tag: &str) -> Option<usize> {
    // ASCII lowercasing keeps byte offsets valid for the original.
    let lower = html.to_ascii_lowercase();
    let needle = format!("</{tag}");
    lower
        .match_indices(&needle)
        .find(|(at, _)| lower[at + needle.len()..].trim_start().starts_with('>'))
        .map(|(at, _)| at)
}

/// Returns `html` unchanged unless it mentions Hubble, so plain pages keep
/// their own styles and layout.
pub fn inject(html: Vec<u8>, runtime: &Runtime) -> Vec<u8> {
    if !html.windows(6).any(|w| w == b"hubble") {
        return html;
    }
    let mut page = String::from_utf8_lossy(&html).into_owned();
    let head = format!(
        "\n<style data-hubble-injected=\"hubble-theme\" type=\"text/tailwindcss\">\n{}\n</style>\n{}\n{}\n",
        runtime.theme,
        script("hubble-runtime", runtime.hubble),
        script("tailwind-browser", runtime.tailwind),
    );
    page.insert_str(close_tag(&page, "head").unwrap_or(0), &head);
    // Alpine starts as soon as it runs, so it goes after the page's own markup.
    let tail = format!("\n{}\n", script("alpine", runtime.alpine));
    let end = close_tag(&page, "body").unwrap_or(page.len());
    page.insert_str(end, &tail);
    page.into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    const RUNTIME: Runtime = Runtime {
        theme: "THEME",
        hubble: "RUNTIME",
        tailwind: "TAILWIND",
        alpine: "ALPINE",
    };

    fn run(html: &str) -> String {
        String::from_utf8(inject(html.as_bytes().to_vec(), &RUNTIME)).unwrap()
    }

    #[test]
    fn leaves_plain_pages_alone() {
        assert_eq!(run("<head></head><body>hi</body>"), "<head></head><body>hi</body>");
    }

    #[test]
    fn injects_in_desktop_order_and_places() {
        let out = run("<HEAD><title>é</title></HEAD ><body><p>hubble</p></BODY>");
        let at = |s: &str| out.find(s).unwrap_or_else(|| panic!("{s}"));
        assert!(at("</title>") < at("THEME"));
        assert!(at("THEME") < at("RUNTIME"));
        assert!(at("RUNTIME") < at("TAILWIND"));
        assert!(at("TAILWIND") < at("</HEAD >"));
        assert!(at("<p>") < at("ALPINE"));
        assert!(at("ALPINE") < at("</BODY>"));
    }

    #[test]
    fn handles_missing_tags() {
        let out = run("<p>__hubble</p>");
        assert!(out.starts_with("\n<style"));
        assert!(out.ends_with("ALPINE\n</script>\n"));
    }
}
