# Same pinned Ubuntu/glibc floor as Cordyceps' retained Linux patch builder.
FROM ubuntu:22.04@sha256:08ea48a03a3e78ebc7cd526e6a275053223aadd88bfc09cc49b06d5281525fde AS tools
ARG TARGET=linux-x64
# arm64 needs one static library, libcap.a, beside the cross compiler. It is
# downloaded and unpacked, not installed: installing it pulls in libc6:arm64,
# which apt accepts only at amd64's exact version, and Ubuntu publishes the two
# architectures up to an hour apart.
RUN if [ "$TARGET" = linux-arm64 ]; then \
      dpkg --add-architecture arm64 && \
      sed -i 's/^deb /deb [arch=amd64] /' /etc/apt/sources.list && \
      printf '%s\n' \
        'deb [arch=arm64] http://ports.ubuntu.com/ubuntu-ports jammy main universe' \
        'deb [arch=arm64] http://ports.ubuntu.com/ubuntu-ports jammy-updates main universe' \
        'deb [arch=arm64] http://ports.ubuntu.com/ubuntu-ports jammy-security main universe' \
        > /etc/apt/sources.list.d/arm64.list; \
    fi && apt-get update && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl xz-utils python3-pip ninja-build \
      pkg-config patchelf libcap-dev libseccomp-dev \
      $(if [ "$TARGET" = linux-arm64 ]; then printf 'gcc-aarch64-linux-gnu binutils-aarch64-linux-gnu libc6-dev-arm64-cross'; fi) \
    && if [ "$TARGET" = linux-arm64 ]; then \
      cd /tmp && apt-get download libcap-dev:arm64 && dpkg --extract libcap-dev_*_arm64.deb / \
      && dpkg-deb --show --showformat='${Version}' libcap-dev_*_arm64.deb > /libcap-version && rm libcap-dev_*_arm64.deb; \
    else dpkg-query --show --showformat='${Version}' libcap-dev > /libcap-version; fi \
    && rm -rf /var/lib/apt/lists/*
# prefer_static is a maintained Meson option newer than Jammy's Meson.
RUN pip3 install --no-cache-dir meson==1.10.2
COPY --from=node:24.20.0-trixie-slim@sha256:a747ad80c8a161b650d79a6da9c422005b91148b18b8d2c669eb5a0b7c07e600 /usr/local/bin/node /usr/local/bin/node

# Only the cross-architecture namespace generator needs the newer syscall
# database. Link it statically into build tools; no libseccomp is shipped.
# Keep Jammy's generator for the two older filters, and for native x64:
# those filters must not change as a side effect of fixing ARM cross-builds.
FROM tools AS namespace-generator
RUN apt-get update && apt-get install -y --no-install-recommends gperf \
    && rm -rf /var/lib/apt/lists/*
ARG LIBSECCOMP_SOURCE_SHA256
COPY --from=seccomp-upstream source.tar.gz /libseccomp.tar.gz
RUN printf '%s  /libseccomp.tar.gz\n' "$LIBSECCOMP_SOURCE_SHA256" | sha256sum -c - \
    && mkdir /libseccomp \
    && tar -xzf /libseccomp.tar.gz --strip-components=1 -C /libseccomp \
    && cd /libseccomp && ./configure --prefix=/generator --disable-shared --enable-static --disable-python \
    && make -j 2 && make install
COPY vendor/seccomp-unix-block.c /namespace-generator.c
RUN cc -O2 -Wall -Wextra -Werror -I/generator/include /namespace-generator.c \
      /generator/lib/libseccomp.a -o /namespace-generator

FROM tools AS build
ARG TARGET=linux-x64
COPY --from=namespace-generator /namespace-generator /namespace-generator
COPY --from=namespace-generator /libseccomp/tools/scmp_bpf_sim /filter-tools/scmp_bpf_sim
COPY --from=namespace-generator /libseccomp/tools/scmp_bpf_disasm /filter-tools/scmp_bpf_disasm
COPY --from=namespace-generator /libseccomp/tools/scmp_sys_resolver /filter-tools/scmp_sys_resolver
ARG SOURCE_SHA256
# build.mjs supplies the pinned tarball from its host cache (build context
# "upstream"); the build itself fetches nothing.
COPY --from=upstream source.tar.xz /source.tar.xz
RUN mkdir /upstream \
    && printf '%s  /source.tar.xz\n' "$SOURCE_SHA256" | sha256sum -c - \
    && tar -xJf /source.tar.xz --strip-components=1 -C /upstream
COPY . /source
ARG SECCOMP_SOURCE_SHA256
ARG SECCOMP_LICENSE_SHA256
RUN test "$(getconf GNU_LIBC_VERSION)" = "glibc 2.35" \
    && printf '%s  /source/vendor/seccomp-unix-block.c\n%s  /source/vendor/LICENSE.sandbox-runtime\n' \
      "$SECCOMP_SOURCE_SHA256" "$SECCOMP_LICENSE_SHA256" | sha256sum -c - \
    && meson setup /compiled /upstream --buildtype=release \
      -Dprefer_static=true -Dselinux=disabled -Dtests=false -Dman=disabled \
      -Dbash_completion=disabled -Dzsh_completion=disabled \
      $(if [ "$TARGET" = linux-arm64 ]; then printf '%s' '--cross-file=/source/linux-arm64.ini'; fi) \
    && meson compile -C /compiled -j 2 \
    && mkdir /out && cp /compiled/bwrap /out/fungi-bwrap \
    && cc -O2 -Wall -Wextra -Werror /source/vendor/seccomp-unix-block.c -lseccomp -o /compiled/seccomp-generator \
    && /compiled/seccomp-generator /out/fungi-seccomp.bpf \
      $(if [ "$TARGET" = linux-arm64 ]; then printf aarch64; else printf x86_64; fi) unix \
    && /compiled/seccomp-generator /out/fungi-seccomp-workspace.bpf \
      $(if [ "$TARGET" = linux-arm64 ]; then printf aarch64; else printf x86_64; fi) workspace \
    && $(if [ "$TARGET" = linux-arm64 ]; then printf /namespace-generator; else printf /compiled/seccomp-generator; fi) /out/fungi-seccomp-namespaces.bpf \
      $(if [ "$TARGET" = linux-arm64 ]; then printf aarch64; else printf x86_64; fi) namespaces \
    && node /source/verify-filters.mjs "$TARGET" /out \
    && chmod 0755 /out/fungi-bwrap \
    && patchelf --print-needed /out/fungi-bwrap > /needed \
    && while read -r lib; do \
      case "$lib" in libc.so.6|ld-linux-x86-64.so.2|ld-linux-aarch64.so.1) ;; \
        *) echo "Unpackaged runtime dependency: $lib" >&2; exit 1 ;; esac; \
    done < /needed \
    && node /source/record.mjs "$TARGET" /out /upstream
FROM scratch
COPY --from=build /out/ /
