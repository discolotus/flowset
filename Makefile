.PHONY: setup setup-dj-sets setup-essentia setup-clap setup-muq-mulan setup-mert setup-essentia-models setup-clap-models setup-muq-mulan-models setup-mert-models setup-semantic-models dev test test-native test-api-runtime-smoke test-semantic-models-smoke test-audio-export-smoke test-mp3-export-smoke lint build desktop-sidecar desktop-build release-preview

setup:
	npm install
	cd apps/api && UV_CACHE_DIR=.uv-cache uv sync

setup-essentia:
	cd apps/api && UV_CACHE_DIR=.uv-cache uv sync --extra essentia

setup-dj-sets:
	cd apps/api && (test -x .venv-recognition/bin/python || UV_CACHE_DIR=.uv-cache uv venv --python 3.12 .venv-recognition)
	cd apps/api && UV_CACHE_DIR=.uv-cache uv pip install --python .venv-recognition/bin/python shazamio==0.8.1

setup-clap:
	cd apps/api && UV_CACHE_DIR=.uv-cache uv sync --extra clap

setup-muq-mulan:
	cd apps/api && UV_CACHE_DIR=.uv-cache uv sync --extra muq-mulan

setup-mert:
	cd apps/api && UV_CACHE_DIR=.uv-cache uv sync --extra mert

setup-clap-models: setup-clap
	cd apps/api && UV_CACHE_DIR=.uv-cache uv run python scripts/download_semantic_models.py clap

setup-muq-mulan-models: setup-muq-mulan
	@test "$(ACCEPT_RESTRICTED_WEIGHTS)" = "1" || (echo "MuQ-MuLan weights are CC-BY-NC-4.0; rerun with ACCEPT_RESTRICTED_WEIGHTS=1" >&2; exit 2)
	cd apps/api && UV_CACHE_DIR=.uv-cache uv run python scripts/download_semantic_models.py muq-mulan --accept-restricted-weights

setup-mert-models: setup-mert
	@test "$(ACCEPT_RESTRICTED_WEIGHTS)" = "1" || (echo "MERT weights are CC-BY-NC-4.0; rerun with ACCEPT_RESTRICTED_WEIGHTS=1" >&2; exit 2)
	@test "$(ACCEPT_TRUSTED_CODE)" = "1" || (echo "MERT executes pinned checkpoint code; rerun with ACCEPT_TRUSTED_CODE=1" >&2; exit 2)
	cd apps/api && UV_CACHE_DIR=.uv-cache uv run python scripts/download_semantic_models.py mert --accept-restricted-weights --accept-trusted-code

setup-semantic-models:
	cd apps/api && UV_CACHE_DIR=.uv-cache uv sync --extra clap --extra muq-mulan --extra mert
	@test "$(ACCEPT_RESTRICTED_WEIGHTS)" = "1" || (echo "MuQ-MuLan/MERT weights are CC-BY-NC-4.0; rerun with ACCEPT_RESTRICTED_WEIGHTS=1" >&2; exit 2)
	@test "$(ACCEPT_TRUSTED_CODE)" = "1" || (echo "MERT executes pinned checkpoint code; rerun with ACCEPT_TRUSTED_CODE=1" >&2; exit 2)
	cd apps/api && UV_CACHE_DIR=.uv-cache uv run python scripts/download_semantic_models.py all --accept-restricted-weights --accept-trusted-code

setup-essentia-models:
	cd apps/api && python3 scripts/download_essentia_models.py

dev:
	npm run dev

test:
	npm test
	$(MAKE) test-native

test-native:
	npm run build --workspace @playlist-optimizer/web
	./scripts/prepare_native_test.sh
	cargo test --manifest-path src-tauri/Cargo.toml --lib --locked

test-api-runtime-smoke:
	cd apps/api && UV_CACHE_DIR=.uv-cache uv run python ../../scripts/smoke_test_api_runtime.py

test-semantic-models-smoke:
	cd apps/api && UV_CACHE_DIR=.uv-cache uv run python scripts/smoke_test_semantic_models.py clap
	cd apps/api && UV_CACHE_DIR=.uv-cache uv run python scripts/smoke_test_semantic_models.py muq-mulan
	cd apps/api && UV_CACHE_DIR=.uv-cache uv run python scripts/smoke_test_semantic_models.py mert

test-audio-export-smoke:
	npm run build --workspace @playlist-optimizer/web
	./scripts/prepare_native_test.sh
	cargo test --manifest-path src-tauri/Cargo.toml --lib --locked \
		mp3_export::tests::smoke_ -- --ignored --nocapture
	cargo test --manifest-path src-tauri/Cargo.toml --lib --locked \
		rekordbox_export::tests::smoke_ -- --ignored --nocapture

test-mp3-export-smoke: test-audio-export-smoke

lint:
	npm run lint

build:
	npm run build

desktop-sidecar:
	npm run desktop:sidecar

desktop-build:
	npm run desktop:build

release-preview:
	@test -n "$(VERSION)" || (echo "usage: make release-preview VERSION=0.1.0-preview.1" >&2; exit 2)
	./scripts/package_macos_release.sh --version "$(VERSION)" --unsigned
