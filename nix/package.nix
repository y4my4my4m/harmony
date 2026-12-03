# Harmony's desktop app for NixOS and Nix on Linux: the released .deb, unpacked, with its
# library paths set for the Nix store. The program is the release binary.
#
# release.json holds the version and the hash of that release's .deb.
#
# Derived from harmony#223 (Zane Helton).
{
  lib,
  stdenv,
  fetchurl,
  dpkg,
  autoPatchelfHook,
  makeWrapper,
  wrapGAppsHook4,

  alsa-lib,
  at-spi2-core,
  cairo,
  cups,
  dbus,
  expat,
  gdk-pixbuf,
  glib,
  graphene,
  gsettings-desktop-schemas,
  gtk4,
  libdrm,
  libgbm,
  libGL,
  libpulseaudio,
  libva,
  libx11,
  libxcb,
  libxcomposite,
  libxdamage,
  libxext,
  libxfixes,
  libxkbcommon,
  libxrandr,
  libxshmfence,
  libxtst,
  nspr,
  nss,
  pango,
  pipewire,
  speechd-minimal,
  systemdLibs,
  wayland,
}:

let
  release = lib.importJSON ./release.json;

  # Loaded by CEF with dlopen: in no DT_NEEDED list, so autoPatchelfHook does not see them.
  dlopenLibs = [
    libdrm
    libGL
    libpulseaudio
    libva
    libxshmfence
    pipewire
    speechd-minimal
  ];
in
stdenv.mkDerivation (finalAttrs: {
  pname = "harmony";
  inherit (release) version;

  src = fetchurl {
    url = "https://github.com/y4my4my4m/harmony/releases/download/v${finalAttrs.version}/Harmony_Linux_V${finalAttrs.version}.deb";
    inherit (release) hash;
  };

  nativeBuildInputs = [
    dpkg
    autoPatchelfHook
    makeWrapper
    wrapGAppsHook4
  ];

  buildInputs = [
    alsa-lib
    at-spi2-core
    cairo
    cups
    dbus
    expat
    gdk-pixbuf
    glib
    graphene
    gsettings-desktop-schemas
    gtk4
    libgbm
    libx11
    libxcb
    libxcomposite
    libxdamage
    libxext
    libxfixes
    libxkbcommon
    libxrandr
    libxtst
    nspr
    nss
    pango
    systemdLibs
    wayland
  ];

  # The dlopen calls are made inside libcef.so and the ANGLE libraries, so every ELF file of
  # the payload gets the directories, not the executable alone.
  appendRunpaths = map (p: "${lib.getLib p}/lib") dlopenLibs;

  dontConfigure = true;
  dontBuild = true;
  # The payload is prebuilt: stripping libcef.so takes minutes and alters the release binary.
  dontStrip = true;

  # chrome-sandbox is setuid root in the archive. The build user cannot keep the bit and the
  # store refuses it.
  unpackPhase = ''
    runHook preUnpack
    dpkg-deb --fsys-tarfile $src | tar -x --no-same-permissions --no-same-owner
    runHook postUnpack
  '';

  installPhase = ''
    runHook preInstall

    mkdir -p $out/share
    cp -a usr/share/Harmony usr/share/applications usr/share/icons $out/share/
    chmod 755 $out/share/Harmony/chrome-sandbox

    # LICENSE names these four files as required of every redistribution.
    install -Dm644 ${../LICENSE} $out/share/doc/harmony/LICENSE
    install -Dm644 ${../LICENSE-ADDITIONAL-TERMS.md} $out/share/doc/harmony/LICENSE-ADDITIONAL-TERMS.md
    install -Dm644 ${../COPYRIGHT} $out/share/doc/harmony/COPYRIGHT
    install -Dm644 ${../TRADEMARK.md} $out/share/doc/harmony/TRADEMARK.md

    runHook postInstall
  '';

  # One wrapper, written below, in place of the hook's own.
  dontWrapGApps = true;

  # APPIMAGE and APPDIR inherited from an AppImage parent would mark this install as a
  # self-updating AppImage.
  #
  # HARMONY_LAUNCHER is the path the wrapper was started by: a profile path such as
  # /run/current-system/sw/bin/harmony, which outlives the store path of one version. The
  # app writes it to the "Launch at login" entry in place of its own executable. The shell
  # wrapper is needed for $0; the binary wrapper has no --run.
  #
  # argv[0] stays the wrapper's path, as /usr/bin/harmony is for the .deb.
  preFixup = ''
    makeShellWrapper $out/share/Harmony/harmony $out/bin/harmony \
      "''${gappsWrapperArgs[@]}" \
      --inherit-argv0 \
      --unset APPIMAGE \
      --unset APPDIR \
      --run 'case "$0" in /*) export HARMONY_LAUNCHER="$0" ;; esac'
  '';

  meta = {
    description = "Federated chat application with real-time messaging, voice calls and ActivityPub";
    homepage = "https://mony.lol";
    downloadPage = "https://github.com/y4my4my4m/harmony/releases";
    changelog = "https://github.com/y4my4my4m/harmony/blob/v${finalAttrs.version}/CHANGELOG.md";
    # Version 3 only (COPYRIGHT). LICENSE-ADDITIONAL-TERMS.md holds terms under section 7.
    license = lib.licenses.agpl3Only;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    platforms = [ "x86_64-linux" ];
    mainProgram = "harmony";
  };
})
