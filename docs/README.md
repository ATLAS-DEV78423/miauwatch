# Miauwatch documentation

## Using Miauwatch

- [Features](features.md): what Miauwatch does, with a page per area in [features/](features/) and the current limitations
- [Philosophy](philosophy.md): why it works the way it does

## Hosting it

- [Getting started](setup/getting-started.md): build from source, configure, first administrator, first sources
- [Docker setup](setup/docker-setup.md): prebuilt images, combining Compose files, local network, VPN, HTTPS, updates
- [Environment variables](setup/environment-variables.md)
- [FlareSolverr](setup/flaresolverr.md)
- [Samsung TV app](setup/samsung-tv.md)

## Working on it

Start with [CONTRIBUTING.md](../CONTRIBUTING.md): setup, everyday commands and how to open a pull request.

- [Project layout](development/project-layout.md): workspaces, toolchain and every root command
- [Testing](development/testing.md): test runners, E2E, screenshots and CI
- [Coding conventions](development/coding-conventions.md) and [maintainability and performance](development/maintainability-and-performance.md)
- [HTTP VCR](development/http-vcr.md) and [provider fixtures](development/provider-fixtures.md): recorded responses in tests
- [CSS architecture](development/css-architecture.md): build-time styles with vanilla-extract
- [Tracing](development/tracing.md): OpenTelemetry and Jaeger
- [Bun compatibility](development/bun-compatibility.md) and [TV benchmarks](development/tv-benchmarks.md)

## How it works

- [Architecture index](architecture/README.md), starting from the [system overview](architecture/system-overview.md) and the [diagrams](architecture/diagrams.md)
- [Backend documentation](../backend/README.md) and the service READMEs: [media catalog](../services/media-catalog/README.md), [sources](../services/sources/README.md), [media-load](../services/media-load/README.md)

## Plans

[plans/](plans/README.md) keeps plans, roadmaps and past investigations. They don't describe the current system; everything outside that folder does. Planned work is listed in [ToDo.md](../ToDo.md).
