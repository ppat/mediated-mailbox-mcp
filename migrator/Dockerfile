# The migrator's image, which the migration step runs (ADR-0048, ADR-0049, ADR-0139). It holds the migrator's binary
# and nothing else, and the binary carries the migration chain it applies. Build it from the repository root.
#
#   docker build --file migrator/Dockerfile .

FROM public.ecr.aws/docker/library/golang:1.27.5-trixie@sha256:0927a69e8e51ee2a7c8a9eebd81faf0dc9b363f3192a7e84f8c9b41635565f3c AS server
WORKDIR /src
COPY go.mod go.sum ./
COPY core core
COPY db db
COPY process process
COPY migrator/main.go migrator/main.go
COPY migrator/app migrator/app
COPY migrator/internal migrator/internal
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/mediated-mailbox-migrator ./migrator

FROM gcr.io/distroless/static-debian13:nonroot@sha256:e2e927ec666bae08560abb3c55d0659eceabb657f56b6782ab500a9fc7f555e3
COPY --from=server /out/mediated-mailbox-migrator /mediated-mailbox-migrator
ENTRYPOINT ["/mediated-mailbox-migrator"]
