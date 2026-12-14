# Builds lwan from vendor/lwan into vendor/prefix, then links it statically.
PREFIX := $(CURDIR)/vendor/prefix
LWAN_A := $(PREFIX)/lib/liblwan.a
PC := PKG_CONFIG_PATH=$(PREFIX)/lib/pkgconfig pkg-config

loyalty-server: main.c $(LWAN_A)
	$(CC) -O2 -DNDEBUG -Wall -Wextra -o $@ main.c $(shell $(PC) --cflags lwan) \
		$(LWAN_A) $(filter-out -L% -llwan,$(shell $(PC) --libs lwan)) -lsqlite3 -lz -lpthread -ldl

# MTUNE_NATIVE=OFF: lwan defaults to -march=native, so a binary built on a CI runner dies
# with SIGILL (exit 132) on an older CPU such as a NAS's.
$(LWAN_A): vendor/lwan
	cmake -S vendor/lwan -B vendor/lwan/build -DCMAKE_BUILD_TYPE=Release -DMTUNE_NATIVE=OFF -DCMAKE_INSTALL_PREFIX=$(PREFIX)
	$(MAKE) -C vendor/lwan/build install

vendor/lwan:
	# Pinned: lwan master (Dec 2026) crashes in its timer wheel under concurrent load.
	git clone --depth 1 --branch v0.7 https://github.com/lpereira/lwan.git $@
	# Heap overflow in lwan's scheduling table when n_threads < CPU count (main.c uses 1).
	git -C $@ apply $(CURDIR)/patches/lwan-schedtbl.patch

clean:
	rm -f loyalty-server

test: loyalty-server
	./test.sh

run: loyalty-server
	./loyalty-server

.PHONY: clean test run
