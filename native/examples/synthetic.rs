//! `synthetic <folder> [slices] [size] [series]` writes a made-up CT study for measurements.

use pacsman_native::synthetic::{Image, ct_slice};

fn main() -> std::io::Result<()> {
    let mut arguments = std::env::args().skip(1);
    let folder = std::path::PathBuf::from(arguments.next().expect("Give a folder."));
    let mut number = |default: u32| arguments.next().map_or(default, |text| text.parse().expect("Give a number."));
    let (slices, size, series) = (number(400), number(512) as u16, number(2));
    let mut noise = 1;
    for number in 1..=series {
        for z in 0..slices {
            Image {
                series: number,
                instance: z + 1,
                description: format!("Synthetic CT {number}"),
                rows: size,
                cols: size,
                position: [-179.0, -179.0, f64::from(z)],
                pixels: ct_slice(size, slices, z, &mut noise),
                window: Some(if number == 1 { (40.0, 400.0) } else { (-600.0, 1600.0) }),
                ..Image::default()
            }.write(&folder)?;
        }
    }
    Ok(())
}
