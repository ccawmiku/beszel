FROM alpine:3.23 AS certificates

FROM scratch AS hub
ARG REVISION
LABEL org.opencontainers.image.revision=$REVISION
COPY --from=certificates /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --chmod=0555 beszel /beszel
COPY --chmod=0444 BUILD.json /BUILD.json
VOLUME ["/beszel_data"]
EXPOSE 8090
ENTRYPOINT ["/beszel"]
CMD ["serve", "--http", "0.0.0.0:8090", "--dir", "/beszel_data"]

FROM scratch AS agent
ARG REVISION
LABEL org.opencontainers.image.revision=$REVISION
COPY --from=certificates /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=certificates /tmp /tmp
COPY --chmod=0444 amdgpu.ids /usr/share/libdrm/amdgpu.ids
COPY --chmod=0555 beszel-agent /beszel-agent
COPY --chmod=0444 BUILD.json /BUILD.json
VOLUME ["/var/lib/beszel-agent"]
ENTRYPOINT ["/beszel-agent"]
