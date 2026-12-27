//! Writes the values of each DICOM file in a folder as 64-bit floats, to compare with another decoder:
//! `values <folder>`

use std::{fs, path::PathBuf};

use pacsman_native::{header::{self, Interner}, slice::{Kind, Slice}};

fn main() {
    let folder = PathBuf::from(std::env::args_os().nth(1).expect("a folder"));
    for entry in fs::read_dir(folder).expect("the folder can be read").flatten() {
        let path = entry.path();
        if path.extension().is_none_or(|extension| extension != "dcm") {
            continue;
        }
        let name = path.file_stem().unwrap_or_default().to_string_lossy().into_owned();
        let result = header::read_file(&path, &Interner::default())
            .map_err(|error| error.to_string())
            .and_then(|header| header.ok_or("not an image".into()))
            .and_then(|header| Slice::open(&path, &header, true));
        match result {
            Ok(slice) => {
                let values: Vec<f64> = match slice.kind {
                    Kind::Rgb => slice.bytes().iter().map(|value| f64::from(*value)).collect(),
                    _ => (0..slice.rows * slice.cols).map(|index| slice.value(index)).collect(),
                };
                let bytes: Vec<u8> = values.iter().flat_map(|value| value.to_le_bytes()).collect();
                fs::write(path.with_extension("out"), bytes).expect("the values can be written");
            }
            Err(error) => println!("{name}: {error}"),
        }
    }
}
