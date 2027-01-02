# Builds CharLS with the same C runtime as the rest of the program. See .cargo/config.toml.
set(CMAKE_MSVC_RUNTIME_LIBRARY MultiThreaded CACHE STRING "")
