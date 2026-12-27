# PACSman Native preview

A DICOM viewer that draws its own window instead of running a web engine, to use less memory on small PCs.
It is a separate program: the current PACSman, its installer and its updater do not include or need it.

**Preview. Not for diagnosis.**

## What it does

- Opens folders, DICOM files, ZIPs, studies the current PACSman has downloaded, and studies from the PACS
  set up in the current PACSman (C-GET or C-MOVE). Images can be read while the rest are still arriving.
- Scrolling, windowing, MPR, MIP, MinIP, rotated planes, rulers, ellipses, layouts and synced scrolling,
  with the current viewer's mouse buttons and keys.

It only reads the current app's settings and downloads. On a PACS it can only search and retrieve.

Not included: multiframe images, 3D rendering, series alignment, export, RIS links and updates.

## How it stays small

- Uncompressed pixels are mapped from the files, so Windows can drop and re-read them.
- Decoded pixels stay in memory up to a quarter of what is free, then go to a file that deletes itself.
- Images are drawn when something changes, never on a timer. 

## Image detail

Speed never costs detail. Images that move are drawn exactly like still ones, at full resolution. When the PC
can't keep up, it shows fewer frames, not coarser ones. An image is fitted to the screen's own pixels
by the processor, with a method that keeps findings one or two pixels wide at least as visible as the current
viewer does, and that adds no false rims along edges. The zoom in the corner is in screen pixels per image pixel:
below 100% the screen has too few pixels for the image, so small findings lose contrast. Enlarge the pane or zoom in.

Scrolling shows every image in turn, one per screen refresh. Behind a very fast wheel it takes even steps of two or
three, so that the picture settles about a fifth of a second after the wheel stops. On a screen that manages only a few
pictures a second it trails longer instead of making one jump.

## Build and test

Building needs Rust, a C++ compiler and CMake (for JPEG-LS).

    cargo build --release
    cargo test --release                                  # needs Node, to compare with the current viewer's code
    cargo run --release --example synthetic -- <folder>   # makes a study of invented images
    pacsman-native --measure report.json <folder>         # opens it, scrolls in bursts, writes timings and memory

`--measure report.json --simulated-pacs` does the same while a study arrives from the PACS selected in the
settings, and only if that PACS is on this computer.
`--direct3d` draws with Direct3D 12. Without it, that happens only when OpenGL does not work.
