# pi-rattle

This repository contains a Linux x86-64 build skeleton for a Rattle port of the Pi coding-agent harness. The `pi` entry point calls a small C library to print a banner and exit. It does not implement Pi's CLI, agent, providers, RPC, or simulations. The [parity adapter design](docs/parity-adapter.md) is not implemented.

## Build

Use Bash, a C compiler and archiver, and a Rattle checkout at revision `3237c1496bb7566637d2bacf51c67d8c984d4e56`. The default checkout location is `../rattle`, relative to this repository:

```sh
git clone https://github.com/anthropics/rattle ../rattle
git -C ../rattle switch --detach 3237c1496bb7566637d2bacf51c67d8c984d4e56
(cd ../rattle/antt && rustup target add x86_64-unknown-linux-musl)
(cd ../rattle/rattle && ./bootstrap.sh)
./build.sh
./tests/smoke.sh
```

The build script targets `build/pi` and requests Rattle `-O3 --whole-program --no-fallback`. It links a C archive into the foreign image and joins the Rattle object to it. The executable is an unproved build; it carries no Rattle verification claim. Set `RATTLE_ROOT` to the directory containing Rattle's `library/` and `build/` if the checkout is elsewhere, or `RATTLE_COMPILER` to override the compiler path.
