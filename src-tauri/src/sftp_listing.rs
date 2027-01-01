//! The OpenSSH sftp client's `ls -la` listing text, parsed into rows.
//!
//! The native file browser has no structured directory read: the sftp client
//! has no stat command, and its `ls` prints one line per entry with the name
//! printed raw. A name can therefore contain the characters the listing uses
//! for itself — a newline, a control character, the ` -> ` that separates a
//! link's name from its target — and a name the text cannot describe
//! faithfully would send an action to a file other than the one the user
//! selected.
//!
//! Every row therefore carries a verdict. Either the row's path is the entry
//! the user sees, or the row is listed with the reason why no action can be
//! offered on it. The browser runtime reads directories through a structured
//! API, so it never needs this verdict; the native half needs it because it
//! reads the listing as text.
//!
//! The module has no dependency outside the standard library, so its rules
//! can be exercised on their own.

/// The text between a link's name and its target.
const LINK_SEPARATOR: &str = " -> ";

/// The name shown for an entry whose name the listing could not read at all.
pub(crate) const UNREADABLE_NAME: &str = "(name could not be read)";

/// Why no action can be offered on an entry.
pub(crate) const BLOCKED_CONTROL_CHARACTERS: &str =
    "This name contains control characters, so it cannot be addressed safely.";
pub(crate) const BLOCKED_SPLIT_NAME: &str =
    "The listing split this name across lines, so it cannot be addressed safely.";
pub(crate) const BLOCKED_AMBIGUOUS_LINK: &str =
    "This link's name cannot be read safely from the listing, so it cannot be addressed safely.";
pub(crate) const BLOCKED_DUPLICATE_PATH: &str =
    "Another entry in this listing resolves to the same path, so it cannot be addressed safely.";
pub(crate) const BLOCKED_UNREADABLE_LISTING: &str =
    "This listing was not in the expected format, so no entry in it can be addressed safely.";

/// One entry of a listing, with the verdict about its name.
pub(crate) struct ListingRow {
    /// The mode token of the row, e.g. `-rw-r--r--`.
    pub mode: String,
    /// The name to show for the entry.
    pub name: String,
    /// The path the row addresses. It is the selected entry only when
    /// `blocked_reason` is `None`.
    pub path: String,
    /// The size token of the row.
    pub size: u64,
    /// The month token of the row.
    pub month: String,
    /// The day token of the row.
    pub day: String,
    /// The time-or-year token of the row.
    pub time_or_year: String,
    /// The row is a symlink, whatever it points at.
    pub linked: bool,
    /// Why no action can be offered on this row, when it cannot.
    pub blocked_reason: Option<String>,
}

pub(crate) fn normalize_remote_path(pathname: &str) -> String {
    let mut segments = Vec::new();

    for segment in pathname.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                let _ = segments.pop();
            }
            _ => segments.push(segment),
        }
    }

    if segments.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", segments.join("/"))
    }
}

/// One line of a listing.
enum Line {
    /// A row for an entry.
    Row(ListingRow),
    /// A row that is not a user file, such as `.` or `..`.
    NotAnEntry,
    /// Not a row at all.
    NotARow,
    /// A row whose fields are not the ones the listing is expected to print.
    MalformedRow,
}

/// Read a listing into rows, and say for each row whether the text named the
/// entry faithfully.
pub(crate) fn parse_listing(target_path: &str, output: &str) -> Vec<ListingRow> {
    let mut rows: Vec<ListingRow> = Vec::new();
    let mut listing_unreadable = false;

    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || is_listing_header(trimmed) {
            continue;
        }

        match parse_row(target_path, line) {
            Line::Row(row) => rows.push(row),
            Line::NotAnEntry => {}
            Line::NotARow => {
                // A line that is not a row is either noise or the rest of a
                // name that contains a newline. The row above it was cut at
                // that newline: the name it shows is a prefix of the real one,
                // and the path it builds can name a different file, so the
                // row above is listed without any action.
                if let Some(previous) = rows.last_mut() {
                    if previous.blocked_reason.is_none() {
                        previous.blocked_reason = Some(BLOCKED_SPLIT_NAME.to_string());
                    }
                }
            }
            Line::MalformedRow => {
                // A row that does not have the fields the listing prints
                // means the listing is not in the format this reader knows,
                // so no name in it can be read from the text. The row is
                // listed without a name and without an action, and so is
                // every other row of the listing.
                listing_unreadable = true;
                rows.push(ListingRow {
                    mode: String::new(),
                    name: UNREADABLE_NAME.to_string(),
                    path: normalize_remote_path(&format!(
                        "{}/{}",
                        target_path.trim_end_matches('/'),
                        UNREADABLE_NAME
                    )),
                    size: 0,
                    month: String::new(),
                    day: String::new(),
                    time_or_year: String::new(),
                    linked: false,
                    blocked_reason: Some(BLOCKED_UNREADABLE_LISTING.to_string()),
                });
            }
        }
    }

    if listing_unreadable {
        for row in rows.iter_mut() {
            row.blocked_reason = Some(BLOCKED_UNREADABLE_LISTING.to_string());
        }
        return rows;
    }

    block_duplicate_paths(&mut rows);
    rows
}

/// Lines the listing prints that are not entries.
fn is_listing_header(line: &str) -> bool {
    line.starts_with("total ")
        || line.starts_with("Connected to ")
        || line.starts_with("Remote working directory:")
}

/// Whether a token is a mode the listing prints, such as `-rw-r--r--`.
fn is_mode_token(token: &str) -> bool {
    let mut characters = token.chars();
    let kind = match characters.next() {
        Some(kind) => kind,
        None => return false,
    };
    if !"-dlcbps".contains(kind) {
        return false;
    }
    token.len() >= 10
        && token
            .chars()
            .skip(1)
            .all(|character| "rwxstST-+@.".contains(character))
}

fn parse_row(target_path: &str, line: &str) -> Line {
    // Read only the eight metadata fields as whitespace-separated tokens.
    // OpenSSH separates the timestamp and name with one space; everything
    // after that separator belongs to the name, including whitespace.
    let mut rest = line.trim_start();
    let mut parts: Vec<&str> = Vec::with_capacity(8);
    for _ in 0..8 {
        let end = match rest.find(char::is_whitespace) {
            Some(end) => end,
            None => return Line::NotARow,
        };
        parts.push(&rest[..end]);
        rest = &rest[end..];
        if parts.len() < 8 {
            rest = rest.trim_start();
        }
    }
    let mode = parts[0];
    if !is_mode_token(mode) {
        return Line::MalformedRow;
    }
    let size = match parts[4].parse::<u64>() {
        Ok(size) => size,
        Err(_) => return Line::MalformedRow,
    };
    let raw_name = match rest.chars().next() {
        Some(first) => &rest[first.len_utf8()..],
        None => return Line::NotARow,
    };

    // Only a real symlink splits on the arrow: for any other entry the arrow
    // is a character of the name.
    let linked = mode.starts_with('l');
    let mut blocked_reason = None;
    let name = if linked {
        let arrows = raw_name.matches(LINK_SEPARATOR).count();
        if arrows == 0 {
            raw_name.to_string()
        } else if arrows == 1 {
            raw_name
                .split(LINK_SEPARATOR)
                .next()
                .unwrap_or(raw_name)
                .to_string()
        } else {
            // More than one arrow: the text cannot say where the name ends
            // and the target begins, so the name cannot be read. The longest
            // candidate is shown, but the row is listed without any action,
            // because the row may name a different file.
            blocked_reason = Some(BLOCKED_AMBIGUOUS_LINK.to_string());
            let parts: Vec<&str> = raw_name.split(LINK_SEPARATOR).collect();
            parts[..parts.len() - 1].join(LINK_SEPARATOR)
        }
    } else {
        raw_name.to_string()
    };

    let name = name.rsplit('/').next().unwrap_or(name.as_str()).to_string();
    if name == "." || name == ".." {
        return Line::NotAnEntry;
    }
    if name.is_empty() {
        // The name began with a newline, so the listing cut it in half: the
        // row names nothing the client can address.
        return Line::Row(ListingRow {
            mode: mode.to_string(),
            name: UNREADABLE_NAME.to_string(),
            path: normalize_remote_path(&format!(
                "{}/{}",
                target_path.trim_end_matches('/'),
                UNREADABLE_NAME
            )),
            size,
            month: parts[5].to_string(),
            day: parts[6].to_string(),
            time_or_year: parts[7].to_string(),
            linked: false,
            blocked_reason: Some(BLOCKED_SPLIT_NAME.to_string()),
        });
    }

    // A name with a control character in it cannot be sent to the sftp
    // client, so no action can be offered on it either.
    if blocked_reason.is_none() && name.chars().any(char::is_control) {
        blocked_reason = Some(BLOCKED_CONTROL_CHARACTERS.to_string());
    }

    Line::Row(ListingRow {
        mode: mode.to_string(),
        path: normalize_remote_path(&format!(
            "{}/{}",
            target_path.trim_end_matches('/'),
            name
        )),
        name,
        size,
        month: parts[5].to_string(),
        day: parts[6].to_string(),
        time_or_year: parts[7].to_string(),
        linked,
        blocked_reason,
    })
}

/// Two rows that resolve to the same path cannot both be the entry they
/// name: one of them is a name the listing cut in half, and the other is the
/// file the cut name points at. Neither is offered an action, because the
/// user cannot tell which one the row means.
fn block_duplicate_paths(rows: &mut [ListingRow]) {
    let mut counts: Vec<(String, usize)> = Vec::new();
    for row in rows.iter() {
        if row.blocked_reason.is_some() {
            continue;
        }
        match counts.iter_mut().find(|(path, _)| *path == row.path) {
            Some((_, count)) => *count += 1,
            None => counts.push((row.path.clone(), 1)),
        }
    }

    for row in rows.iter_mut() {
        if row.blocked_reason.is_some() {
            continue;
        }
        if counts
            .iter()
            .any(|(path, count)| *path == row.path && *count > 1)
        {
            row.blocked_reason = Some(BLOCKED_DUPLICATE_PATH.to_string());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row_names(output: &str) -> Vec<(String, Option<String>)> {
        parse_listing("/files", output)
            .into_iter()
            .map(|row| (row.name, row.blocked_reason))
            .collect()
    }

    #[test]
    fn a_regular_file_keeps_an_arrow_in_its_name() {
        // Only a real symlink splits on the arrow. For anything else the
        // arrow is a character of the name.
        let rows = parse_listing(
            "/files",
            "-rw-r--r-- 1 test test 12 Jan 1 12:00 report -> final.txt\n",
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].name, "report -> final.txt");
        assert_eq!(rows[0].path, "/files/report -> final.txt");
        assert!(rows[0].blocked_reason.is_none());
    }

    #[test]
    fn a_link_splits_on_the_arrow() {
        let rows = parse_listing(
            "/files",
            "lrwxr-xr-x 1 test test 12 Jan 1 2026 link -> target\n",
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].name, "link");
        assert_eq!(rows[0].path, "/files/link");
        assert!(rows[0].linked);
        assert!(rows[0].blocked_reason.is_none());
    }

    #[test]
    fn a_link_whose_own_name_has_an_arrow_is_listed_without_an_action() {
        // The listing prints "notes -> draft.txt -> draft.txt" for a link
        // named "notes -> draft.txt". The text cannot say where the name
        // ends, so the row must not offer an action on a path built from a
        // guess: it would name a different file.
        let rows = parse_listing(
            "/files",
            "lrwxrwxrwx 1 test test 8 Jan  1 12:00 notes -> draft.txt -> draft.txt\n",
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0].blocked_reason.as_deref(),
            Some(BLOCKED_AMBIGUOUS_LINK)
        );
        assert_eq!(rows[0].path, "/files/notes -> draft.txt");
    }

    #[test]
    fn a_name_with_a_newline_does_not_point_at_another_file() {
        // The listing prints the name raw, so a newline cuts the row in
        // half. The row above the cut line named only the first part of the
        // name, and that part can be a different file.
        let rows = parse_listing(
            "/files",
            "-rw-r--r-- 1 test test 12 Jan  1 12:00 two\nlines\n",
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].name, "two");
        assert_eq!(rows[0].blocked_reason.as_deref(), Some(BLOCKED_SPLIT_NAME));
    }

    #[test]
    fn the_file_beside_a_cut_name_still_works() {
        // "two\nlines" and "two" both exist. The cut row is listed without an
        // action; the real file "two" is still offered one.
        let rows = parse_listing(
            "/files",
            "-rw-r--r-- 1 test test 12 Jan  1 12:00 two\nlines\n-rw-r--r-- 1 test test 12 Jan  1 12:00 two\n",
        );
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].blocked_reason.as_deref(), Some(BLOCKED_SPLIT_NAME));
        assert!(rows[1].blocked_reason.is_none());
        assert_eq!(rows[1].path, "/files/two");
    }

    #[test]
    fn two_rows_with_the_same_path_are_both_listed_without_an_action() {
        // The second half of a cut name can look like a row of its own. When
        // two rows resolve to the same path, the user cannot tell which one
        // the entry is, so neither offers an action.
        let rows = parse_listing(
            "/files",
            "-rw-r--r-- 1 test test 12 Jan  1 12:00 two\n-rw-r--r-- 1 test test 12 Jan  1 12:00 two\n",
        );
        assert_eq!(rows.len(), 2);
        for row in &rows {
            assert_eq!(
                row.blocked_reason.as_deref(),
                Some(BLOCKED_DUPLICATE_PATH)
            );
        }
    }

    #[test]
    fn a_name_with_a_control_character_is_listed_without_an_action() {
        // The sftp client refuses a path with a control character in it, so
        // no action on this entry can ever reach the file.
        let rows = parse_listing(
            "/files",
            "-rw-r--r-- 1 test test 12 Jan  1 12:00 bell\u{7}file.txt\n",
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0].blocked_reason.as_deref(),
            Some(BLOCKED_CONTROL_CHARACTERS)
        );
    }

    #[test]
    fn a_listing_in_an_unexpected_format_offers_no_action() {
        // A row without the fields the listing prints means the names in it
        // cannot be read from the text, so none of them is offered an action.
        let rows = parse_listing(
            "/files",
            "total 12\n-rw-r--r-- 1 test test not-a-size Jan 1 12:00 notes.txt\n",
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0].blocked_reason.as_deref(),
            Some(BLOCKED_UNREADABLE_LISTING)
        );
    }

    #[test]
    fn an_ordinary_listing_offers_every_entry() {
        let rows = parse_listing(
            "/files",
            "total 12\n\
             drwxr-xr-x 2 test test 4096 Jan  1 12:00 folder\n\
             -rw-r--r-- 1 test test 12 Jan  1 12:00 notes.txt\n\
             lrwxr-xr-x 1 test test 12 Jan  1 12:00 link -> notes.txt\n",
        );
        assert_eq!(
            row_names("total 12\n"),
            Vec::<(String, Option<String>)>::new()
        );
        assert_eq!(rows.len(), 3);
        for row in &rows {
            assert!(row.blocked_reason.is_none(), "{}", row.name);
        }
        assert_eq!(rows[0].name, "folder");
        assert_eq!(rows[1].name, "notes.txt");
        assert_eq!(rows[2].name, "link");
    }
}