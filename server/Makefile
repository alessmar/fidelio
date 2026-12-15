# Builds Kore from vendor/kore as objects for a single binary (no TLS: Tailscale or a
# reverse proxy terminates it), then links them with main.c.
KORE := vendor/kore
KORE_FLAGS := KORE_SINGLE_BINARY=1 TLS_BACKEND=none

loyalty-server: main.c $(KORE)/obj/kore.o
	$(CC) -O2 -DNDEBUG -Wall -Wextra -D_GNU_SOURCE -DKORE_SINGLE_BINARY -I$(KORE)/include -o $@ \
		main.c $(KORE)/obj/*.o \
		$$(cat $(KORE)/obj/ldflags) -lsqlite3

$(KORE)/obj/kore.o: $(KORE)
	mkdir -p $(KORE)/obj
	$(MAKE) -C $(KORE) objects $(KORE_FLAGS)

$(KORE):
	git clone --depth 1 --branch 4.3.0 https://github.com/jorisvink/kore.git $@
	# The parent segfaults restarting a worker that died holding the accept lock.
	git -C $@ apply $(CURDIR)/patches/kore-unlock.patch
	# Synology's kernel has no seccomp filter support: run without the sandbox there instead of failing.
	git -C $@ apply $(CURDIR)/patches/kore-seccomp.patch

clean:
	rm -f loyalty-server

test: loyalty-server
	./test.sh

run: loyalty-server
	./loyalty-server

.PHONY: clean test run
