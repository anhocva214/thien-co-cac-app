//! "Xuất ra .md": writes one Markdown file per note into a new folder inside the folder the
//! user picked. The page sends titles and text only; every name on disk is made here, so
//! nothing it sends can name a path outside that new folder.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::Deserialize;

/// Longest file or folder name made, in characters (Windows allows 255, paths 260 by default).
const MAX_NAME_CHARS: usize = 80;
pub const MAX_FILES: usize = 100_000;
const UNTITLED: &str = "Không tiêu đề";

#[derive(Deserialize)]
pub struct ExportFile {
    pub title: String,
    pub markdown: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ExportError {
    TooMany,
    Io,
}

impl ExportError {
    pub fn code(&self) -> &'static str {
        match self {
            ExportError::TooMany => "too_many_files",
            ExportError::Io => "export_failed",
        }
    }
}

const RESERVED: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1",
    "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// A name Windows accepts as one file or folder name: no separators or reserved characters,
/// not a device name, no trailing dot or space, not empty, at most 80 characters.
pub fn safe_name(title: &str) -> String {
    let replaced: String = title
        .chars()
        .map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { '_' } else { c })
        .take(MAX_NAME_CHARS)
        .collect();
    let trimmed = replaced.trim().trim_end_matches(['.', ' ']).trim();
    if trimmed.is_empty() {
        return UNTITLED.to_string();
    }
    let stem = trimmed.split('.').next().unwrap_or("").trim_end();
    if RESERVED.iter().any(|r| r.eq_ignore_ascii_case(stem)) {
        return format!("_{trimmed}");
    }
    trimmed.to_string()
}

/// File names for the notes, in order: `<title>.md`, or `<title> (2).md`, `(3)`… : the first
/// not taken yet, ignoring case as Windows does. Each title remembers the number it reached,
/// so many notes of one title take linear time.
pub fn file_names(titles: &[&str]) -> Vec<String> {
    let mut taken: HashSet<String> = HashSet::new();
    let mut next: HashMap<String, usize> = HashMap::new();
    titles
        .iter()
        .map(|t| {
            let base = safe_name(t);
            let key = base.to_lowercase();
            let mut n = next.get(&key).copied().unwrap_or(1);
            let mut candidate = if n == 1 { base.clone() } else { format!("{base} ({n})") };
            while taken.contains(&candidate.to_lowercase()) {
                n += 1;
                candidate = format!("{base} ({n})");
            }
            next.insert(key, n + 1);
            taken.insert(candidate.to_lowercase());
            format!("{candidate}.md")
        })
        .collect()
}

/// Makes `<base>/<folder>` (or `<folder> (2)`… if taken) and writes the notes into it.
/// Returns the folder made. Never overwrites a file.
pub fn write(base: &Path, folder: &str, files: &[ExportFile]) -> Result<PathBuf, ExportError> {
    if files.len() > MAX_FILES {
        return Err(ExportError::TooMany);
    }
    let name = safe_name(folder);
    let mut dir = base.join(&name);
    let mut n = 2;
    loop {
        match fs::create_dir(&dir) {
            Ok(()) => break,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && n < 1000 => {
                dir = base.join(format!("{name} ({n})"));
                n += 1;
            }
            Err(_) => return Err(ExportError::Io),
        }
    }
    let titles: Vec<&str> = files.iter().map(|f| f.title.as_str()).collect();
    for (file, name) in files.iter().zip(file_names(&titles)) {
        let mut out = fs::OpenOptions::new().write(true).create_new(true).open(dir.join(name)).map_err(|_| ExportError::Io)?;
        out.write_all(file.markdown.as_bytes()).map_err(|_| ExportError::Io)?;
    }
    Ok(dir)
}

/// The text file of the 24 recovery words: numbered to check a copy, and in one line to paste
/// into "Quên mật khẩu". None if this is not 24 plain words, so the page can save nothing else.
#[cfg_attr(not(desktop), allow(dead_code))]
pub fn words_file(words: &str) -> Option<String> {
    let list: Vec<&str> = words.split(' ').collect();
    if list.len() != 24 || !list.iter().all(|w| (1..=16).contains(&w.len()) && w.bytes().all(|b| b.is_ascii_lowercase())) {
        return None;
    }
    let mut text = String::from(
        "Thiên Cơ Các - 24 từ khôi phục\r\n\r\n\
         Ai có 24 từ này đều mở được ghi chú đã đồng bộ. Cất ở nơi an toàn, không gửi cho ai.\r\n\r\n",
    );
    for (i, w) in list.iter().enumerate() {
        text.push_str(&format!("{:02}. {w}\r\n", i + 1));
    }
    text.push_str(&format!("\r\nĐể dán vào \"Quên mật khẩu\":\r\n{words}\r\n"));
    Some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_words_file_holds_the_words_in_order_and_nothing_else_can_be_saved() {
        let words: Vec<String> = (b'a'..=b'x').map(|c| format!("word{}", c as char)).collect();
        let line = words.join(" ");
        let text = words_file(&line).unwrap();
        assert!(text.contains("01. worda\r\n02. wordb\r\n") && text.contains("24. wordx\r\n"));
        assert!(text.ends_with(&format!("{line}\r\n")));
        for bad in ["", "one two", &words[..23].join(" "), &format!("{line} more"), &line.replace("worda", "../a"), &line.replace("worda", "a\nb")] {
            assert_eq!(words_file(bad), None);
        }
    }

    fn temp(name: &str) -> PathBuf {
        let suffix = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("ghichu-export-{name}-{suffix}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn file(title: &str, markdown: &str) -> ExportFile {
        ExportFile { title: title.into(), markdown: markdown.into() }
    }

    #[test]
    fn keeps_vietnamese_titles_as_they_are() {
        assert_eq!(safe_name("Đi chợ cuối tuần"), "Đi chợ cuối tuần");
        assert_eq!(safe_name("Ghi chú #việc 😀"), "Ghi chú #việc 😀");
    }

    #[test]
    fn replaces_what_windows_refuses_in_a_name() {
        assert_eq!(safe_name("a/b\\c:d*e?f\"g<h>i|j"), "a_b_c_d_e_f_g_h_i_j");
        assert_eq!(safe_name("dòng\tmột\u{0}hai"), "dòng_một_hai");
        assert_eq!(safe_name("../../Windows/system32"), ".._.._Windows_system32");
    }

    #[test]
    fn never_makes_a_device_name_an_empty_name_or_a_trailing_dot() {
        assert_eq!(safe_name("CON"), "_CON");
        assert_eq!(safe_name("lpt1"), "_lpt1");
        assert_eq!(safe_name("nul.txt"), "_nul.txt");
        assert_eq!(safe_name("CONSOLE"), "CONSOLE");
        assert_eq!(safe_name("abc. . "), "abc");
        assert_eq!(safe_name("   "), UNTITLED);
        assert_eq!(safe_name("..."), UNTITLED);
        assert_eq!(safe_name(""), UNTITLED);
    }

    #[test]
    fn cuts_long_titles_by_characters() {
        let long = "ệ".repeat(200);
        let name = safe_name(&long);
        assert_eq!(name.chars().count(), MAX_NAME_CHARS);
        assert!(name.chars().all(|c| c == 'ệ'));
    }

    #[test]
    fn gives_every_note_its_own_file_ignoring_case() {
        assert_eq!(
            file_names(&["A", "a", "A (2)", "", " ", "b"]),
            vec!["A.md", "a (2).md", "A (2) (2).md", "Không tiêu đề.md", "Không tiêu đề (2).md", "b.md"]
        );
    }

    #[test]
    fn names_many_notes_of_the_same_title_quickly() {
        let titles = vec!["a"; 20_000];
        let start = std::time::Instant::now();
        let names = file_names(&titles);
        assert!(start.elapsed() < std::time::Duration::from_secs(2), "{:?}", start.elapsed());
        assert_eq!(names[0], "a.md");
        assert_eq!(names[19_999], "a (20000).md");
        assert_eq!(names.iter().map(|n| n.to_lowercase()).collect::<HashSet<_>>().len(), 20_000);
    }

    #[test]
    fn writes_each_note_into_a_new_folder() {
        let base = temp("write");
        let dir = write(&base, "Ghi chú 2026-12-21", &[file("Đi chợ", "# Đi chợ\n- [ ] trứng\n"), file("Đi chợ", "khác\n")]).unwrap();
        assert_eq!(dir, base.join("Ghi chú 2026-12-21"));
        assert_eq!(fs::read_to_string(dir.join("Đi chợ.md")).unwrap(), "# Đi chợ\n- [ ] trứng\n");
        assert_eq!(fs::read_to_string(dir.join("Đi chợ (2).md")).unwrap(), "khác\n");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn never_writes_into_an_existing_folder_or_outside_the_new_one() {
        let base = temp("again");
        fs::create_dir(base.join("Xuất")).unwrap();
        fs::write(base.join("Xuất").join("a.md"), "cũ").unwrap();
        let dir = write(&base, "Xuất", &[file("a", "mới")]).unwrap();
        assert_eq!(dir, base.join("Xuất (2)"));
        assert_eq!(fs::read_to_string(base.join("Xuất").join("a.md")).unwrap(), "cũ");
        assert_eq!(fs::read_to_string(dir.join("a.md")).unwrap(), "mới");

        let dir = write(&base, "../thoát", &[file("../../x", "y")]).unwrap();
        assert_eq!(dir.parent().unwrap(), base);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        assert!(dir.join(".._.._x.md").exists());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn refuses_more_files_than_allowed() {
        let base = temp("many");
        let files: Vec<ExportFile> = (0..=MAX_FILES).map(|_| file("a", "")).collect();
        assert_eq!(write(&base, "x", &files), Err(ExportError::TooMany));
        assert_eq!(fs::read_dir(&base).unwrap().count(), 0);
        fs::remove_dir_all(base).unwrap();
    }
}
