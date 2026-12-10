FROM alpine:3.25
RUN apk update && apk add --no-cache sqlite-dev zig git
ENV ZIG_VERSION="0.17.1"
WORKDIR /app
COPY . /app
RUN git clone https://codeberg.org/ziglings/exercises/ ziglings || true
RUN tools/fetch-wasm.sh --build $ZIG_VERSION || true
RUN zig build -Doptimize=ReleaseSafe
ENV ADDR="0.0.0.0" PORT="8080" DB_PATH="/app/snippets.db"
EXPOSE 8080
CMD ["/app/zig-out/bin/play-zig"]
