//! The `Exec` key of a desktop entry: argument quoting, escape sequences and
//! the field codes (`%f`, `%u`, `%c`, ...), per the Desktop Entry
//! Specification 1.5. Muelle launches apps by expanding the command itself,
//! never through a shell (plan-linux.md §11, Phase 3).

use std::path::Path;

/// One piece of an `Exec` line: a literal argument or a field code.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Part {
    Literal(String),
    Code(Code),
}

/// A field code and what it stands for when Muelle launches the app.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Code {
    /// `%f`: one file argument.
    FileSingle,
    /// `%F`: several file arguments.
    FileMultiple,
    /// `%u`: one URL argument.
    UrlSingle,
    /// `%U`: several URL arguments.
    UrlMultiple,
    /// `%d`: one directory argument.
    DirSingle,
    /// `%D`: several directory arguments.
    DirMultiple,
    /// `%n`: one display name argument.
    NameSingle,
    /// `%N`: several display name arguments.
    NameMultiple,
    /// `%v`: the deprecated executable name code.
    Deprecated,
    /// `%k`: the desktop file's own location.
    DesktopFile,
    /// `%i`: the icon field code, expanded to `--icon <icon>` when the entry
    /// has an `Icon` and is not a terminal app.
    Icon,
    /// `%c`: the application's name.
    Name,
}

/// What the launcher knows at expansion time. Dock launches carry no file,
/// URL or name arguments; `%k`, `%c` and `%i` come from the entry itself.
#[derive(Clone, Debug, Default)]
pub struct LaunchContext<'a> {
    /// The localized name of the app (`%c`).
    pub name: Option<&'a str>,
    /// The desktop file's path (`%k`).
    pub desktop_file: Option<&'a Path>,
    /// The entry's icon, for `%i`.
    pub icon: Option<&'a str>,
    /// Whether the entry sets `Terminal=true`; `%i` expands to nothing then.
    pub terminal: bool,
}

/// A parsed `Exec` value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExecLine {
    parts: Vec<Part>,
    raw: String,
}

impl ExecLine {
    /// Parses an `Exec` value. Returns `None` when the quoting is unbalanced
    /// or the line is empty, which the specification calls invalid.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        let mut parts: Vec<Part> = Vec::new();
        let mut current = String::new();
        let mut has_current = false;
        let bytes: Vec<char> = raw.chars().collect();
        let mut index = 0;
        let mut in_quotes = false;

        while index < bytes.len() {
            let ch = bytes[index];
            match ch {
                '"' if !in_quotes => {
                    in_quotes = true;
                    index += 1;
                }
                '"' if in_quotes => {
                    in_quotes = false;
                    index += 1;
                }
                '\\' if !in_quotes => {
                    // Outside quotes a backslash escapes the next character.
                    let next = *bytes.get(index + 1)?;
                    current.push(unescape(next)?);
                    has_current = true;
                    index += 2;
                }
                '\\' if in_quotes => {
                    // Inside quotes only `\"` and `\\` escape; anything else
                    // keeps the backslash literally.
                    let next = *bytes.get(index + 1)?;
                    match next {
                        '"' | '\\' => {
                            current.push(next);
                            index += 2;
                        }
                        _ => {
                            current.push('\\');
                            index += 1;
                        }
                    }
                }
                ' ' | '\t' | '\n' if !in_quotes => {
                    if has_current {
                        parts.push(Part::Literal(std::mem::take(&mut current)));
                        has_current = false;
                    }
                    index += 1;
                }
                '%' if !in_quotes => {
                    let next = *bytes.get(index + 1)?;
                    match code_of(next) {
                        Some(code) => {
                            if has_current {
                                parts.push(Part::Literal(std::mem::take(&mut current)));
                                has_current = false;
                            }
                            parts.push(Part::Code(code));
                            index += 2;
                        }
                        // A `%` before anything else is a literal percent.
                        None => {
                            current.push('%');
                            current.push(next);
                            has_current = true;
                            index += 2;
                        }
                    }
                }
                _ => {
                    current.push(ch);
                    has_current = true;
                    index += 1;
                }
            }
        }
        if in_quotes {
            return None;
        }
        if has_current {
            parts.push(Part::Literal(current));
        }
        if parts.is_empty() {
            return None;
        }
        Some(Self {
            parts,
            raw: raw.to_owned(),
        })
    }

    /// The raw `Exec` value this was parsed from.
    #[must_use]
    pub fn raw(&self) -> &str {
        &self.raw
    }

    /// Whether the app accepts file, URL, directory or name arguments, so the
    /// dock knows when a drop can be passed to it (Phase 5).
    #[must_use]
    pub fn accepts_arguments(&self) -> bool {
        self.parts.iter().any(|part| {
            matches!(
                part,
                Part::Code(
                    Code::FileSingle
                        | Code::FileMultiple
                        | Code::UrlSingle
                        | Code::UrlMultiple
                        | Code::DirSingle
                        | Code::DirMultiple
                        | Code::NameSingle
                        | Code::NameMultiple
                )
            )
        })
    }

    /// Expands the line into an argument vector. File, URL, directory and
    /// name codes expand to nothing: the dock launches without arguments.
    #[must_use]
    pub fn expand(&self, context: &LaunchContext<'_>) -> Vec<String> {
        let mut args: Vec<String> = Vec::new();
        for part in &self.parts {
            match part {
                Part::Literal(text) => args.push(text.clone()),
                Part::Code(Code::DesktopFile) => {
                    if let Some(path) = context.desktop_file {
                        args.push(path.to_string_lossy().into_owned());
                    }
                }
                Part::Code(Code::Name) => {
                    if let Some(name) = context.name {
                        args.push(name.to_owned());
                    }
                }
                Part::Code(Code::Icon) => {
                    if let Some(icon) = context.icon.filter(|_| !context.terminal) {
                        args.push("--icon".to_owned());
                        args.push(icon.to_owned());
                    }
                }
                // The argument codes and `%v` expand to nothing here.
                Part::Code(_) => {}
            }
        }
        args
    }
}

fn code_of(ch: char) -> Option<Code> {
    Some(match ch {
        'f' => Code::FileSingle,
        'F' => Code::FileMultiple,
        'u' => Code::UrlSingle,
        'U' => Code::UrlMultiple,
        'd' => Code::DirSingle,
        'D' => Code::DirMultiple,
        'n' => Code::NameSingle,
        'N' => Code::NameMultiple,
        'v' => Code::Deprecated,
        'k' => Code::DesktopFile,
        'i' => Code::Icon,
        'c' => Code::Name,
        _ => return None,
    })
}

/// The escape sequences valid outside quotes; unknown ones keep their
/// character so a malformed entry still launches.
fn unescape(ch: char) -> Option<char> {
    Some(match ch {
        's' => ' ',
        'n' => '\n',
        't' => '\t',
        'b' => '\u{8}',
        '\\' => '\\',
        other => other,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(raw: &str) -> Vec<String> {
        ExecLine::parse(raw)
            .expect("parses")
            .expand(&LaunchContext::default())
    }

    #[test]
    fn parse_should_split_plain_arguments() {
        assert_eq!(args("firefox --new-window"), ["firefox", "--new-window"]);
    }

    #[test]
    fn parse_should_keep_quoted_spaces_together() {
        assert_eq!(args("\"my app\" --flag"), ["my app", "--flag"]);
        assert_eq!(args("\"a b\" \"c d\""), ["a b", "c d"]);
    }

    #[test]
    fn parse_should_honor_escape_sequences_outside_quotes() {
        assert_eq!(args("app\\sname"), ["app name"]);
        assert_eq!(args("a\\tb"), ["a\tb"]);
    }

    #[test]
    fn parse_should_reject_unbalanced_quotes_and_empty_lines() {
        assert!(ExecLine::parse("app \"unclosed").is_none());
        assert!(ExecLine::parse("").is_none());
    }

    #[test]
    fn parse_should_treat_unknown_field_codes_as_literal() {
        assert_eq!(args("app %z"), ["app", "%z"]);
    }

    #[test]
    fn expand_should_fill_name_desktop_file_and_icon_codes() {
        let line = ExecLine::parse("app %c --file %k %i").expect("parses");
        let context = LaunchContext {
            name: Some("My App"),
            desktop_file: Some(Path::new("/usr/share/applications/my.desktop")),
            icon: Some("my-icon"),
            terminal: false,
        };
        assert_eq!(
            line.expand(&context),
            [
                "app",
                "My App",
                "--file",
                "/usr/share/applications/my.desktop",
                "--icon",
                "my-icon"
            ]
        );
    }

    #[test]
    fn expand_should_drop_icon_code_for_terminal_apps() {
        let line = ExecLine::parse("app %i").expect("parses");
        let context = LaunchContext {
            icon: Some("my-icon"),
            terminal: true,
            ..LaunchContext::default()
        };
        assert_eq!(line.expand(&context), ["app"]);
    }

    #[test]
    fn accepts_arguments_should_detect_file_and_url_codes() {
        assert!(
            ExecLine::parse("app %F")
                .expect("parses")
                .accepts_arguments()
        );
        assert!(
            ExecLine::parse("app %u")
                .expect("parses")
                .accepts_arguments()
        );
        assert!(
            !ExecLine::parse("app --flag")
                .expect("parses")
                .accepts_arguments()
        );
    }

    #[test]
    fn inside_quotes_only_quote_and_backslash_escape() {
        assert_eq!(args("\"a\\nb\""), ["a\\nb"]);
        assert_eq!(args("\"a\\\\b\""), ["a\\b"]);
        assert_eq!(args("\"a\\\"b\""), ["a\"b"]);
    }
}
