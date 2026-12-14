# Flatpak builder and test image: flatpak-builder, the GNOME runtime/SDK and a headless X server.
FROM ubuntu:24.04
ARG GNOME=50
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends flatpak flatpak-builder ca-certificates xvfb xauth x11-utils dbus-x11 imagemagick fonts-dejavu-core xdotool procps appstream elfutils
RUN flatpak remote-add --system --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo \
 && flatpak install --system -y --noninteractive flathub org.gnome.Platform//${GNOME} org.gnome.Sdk//${GNOME}
