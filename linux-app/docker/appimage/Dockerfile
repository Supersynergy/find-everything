# AppImage image: the app builder plus Tauri's bundler and the search tools the AppImage carries.
ARG BASE=find-everything-builder:arm64
FROM ${BASE}
RUN apt-get update && apt-get install -y --no-install-recommends xdg-utils squashfs-tools desktop-file-utils fd-find ripgrep fzf xclip zip libxmu6
RUN set -eu; case "$(uname -m)" in \
      x86_64) sum=b1c20ce3911604d27a61b7c7db67bf621e316c6e9d75f52c4b77d78c7069d42a ;; \
      aarch64) sum=b10e939afea858b388d9383fdf2a3d045d024ade5bcae5045251b1c0b9a3562e ;; esac; \
    curl --proto '=https' --tlsv1.2 -fsSL -o /tmp/cli.tgz "https://github.com/tauri-apps/tauri/releases/download/tauri-cli-v2.13.0/cargo-tauri-$(uname -m)-unknown-linux-gnu.tgz"; \
    echo "$sum  /tmp/cli.tgz" | sha256sum -c -; tar -xzf /tmp/cli.tgz -C /usr/local/cargo/bin; rm /tmp/cli.tgz
