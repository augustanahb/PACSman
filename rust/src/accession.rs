/// Matches `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`.
pub fn is_valid(accession: &str) -> bool {
    accession.len() <= 64
        && accession.starts_with(|first: char| first.is_ascii_alphanumeric())
        && accession.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}
