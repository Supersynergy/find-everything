# Window-test host: X server, window manager and WebKit's WebDriver. The app and its
# declared dependencies are installed from the built packages at test time.
FROM debian:trixie-slim
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends xvfb xauth x11-utils openbox dbus-x11 webkit2gtk-driver fonts-dejavu-core libglib2.0-bin ca-certificates \
  && useradd -m -s /bin/bash t
