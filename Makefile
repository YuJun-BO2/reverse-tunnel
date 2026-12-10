NODE ?= node
.PHONY: test bundle linux-amd64 static-linux-amd64

test:
	$(NODE) --test --test-timeout=20000 test/*.test.js

bundle:
	$(NODE) tools/bundle.js

linux-amd64: bundle
	@test "$$(uname -sm)" = "Linux x86_64" || { echo "Build on Linux x86_64"; exit 1; }
	$(NODE) --build-sea build/relay.sea.json
	$(NODE) --build-sea build/client.sea.json
	build/relay --help
	build/client --help

# Supply a fully statically linked, SEA-capable Node build. Check both ELF outputs.
static-linux-amd64: linux-amd64
	@set -eu; for exe in build/relay build/client; do \
	  readelf -h "$$exe" | grep -q 'X86-64'; \
	  if readelf -lW "$$exe" | grep -q INTERP || readelf -dW "$$exe" | grep -q NEEDED; then \
	    echo "$$exe has shared-library dependencies. Set NODE to a fully static Node build."; exit 1; \
	  fi; \
	done

.PHONY: soak
soak:
	$(NODE) --test test/soak.js
