CC      ?= gcc
CFLAGS  := -std=c99 -O2 -Wall -Wextra -Werror -Wpedantic -Wconversion -Wshadow -Wstrict-prototypes -Iinclude
SANFLAGS := -fsanitize=address,undefined -fno-omit-frame-pointer -g
MCUFLAGS := -std=c99 -Os -Wall -Wextra -Werror -Wpedantic -Iinclude \
            -DULDP_WINDOW_SIZE=8 -DULDP_MAX_PAYLOAD=256 -DULDP_CRC_TINY_TABLE

# Asymmetric ESP <-> Server profiles (ESP -> Server uplink heavy)
ESP_ASYM_FLAGS := -std=c99 -Os -Wall -Wextra -Werror -Wpedantic -Wconversion -Wshadow -Wstrict-prototypes -Iinclude \
                  -DULDP_TX_WINDOW_SIZE=16 -DULDP_TX_MAX_PAYLOAD=1024 \
                  -DULDP_RX_WINDOW_SIZE=4  -DULDP_RX_MAX_PAYLOAD=128 \
                  -DULDP_CRC_TINY_TABLE

SRV_ASYM_FLAGS := -std=c99 -O2 -Wall -Wextra -Werror -Wpedantic -Wconversion -Wshadow -Wstrict-prototypes -Iinclude \
                  -DULDP_TX_WINDOW_SIZE=4  -DULDP_TX_MAX_PAYLOAD=128 \
                  -DULDP_RX_WINDOW_SIZE=16 -DULDP_RX_MAX_PAYLOAD=1024

# ESP32 (original) 100 Hz 3-axis accel + extra binary profile (~5.2 KB RAM!)
ESP32_100HZ_FLAGS := -std=c99 -Os -Wall -Wextra -Werror -Wpedantic -Wconversion -Wshadow -Wstrict-prototypes -Iinclude \
                     -DULDP_TX_WINDOW_SIZE=16 -DULDP_TX_MAX_PAYLOAD=256 \
                     -DULDP_RX_WINDOW_SIZE=4  -DULDP_RX_MAX_PAYLOAD=64 \
                     -DULDP_CRC_TINY_TABLE

SRV_100HZ_FLAGS   := -std=c99 -O2 -Wall -Wextra -Werror -Wpedantic -Wconversion -Wshadow -Wstrict-prototypes -Iinclude \
                     -DULDP_TX_WINDOW_SIZE=4  -DULDP_TX_MAX_PAYLOAD=64 \
                     -DULDP_RX_WINDOW_SIZE=16 -DULDP_RX_MAX_PAYLOAD=256

BUILD := build

CORE_SRC := src/uldp.c
UDP_SRC  := src/uldp_udp.c

.PHONY: all test test-san test-mcu test-esp-asym test-esp32-100hz server test-server bench examples size clean

all: $(BUILD)/libuldp.a $(BUILD)/test_unit $(BUILD)/test_udp_integration $(BUILD)/bench_uldp examples

$(BUILD):
	mkdir -p $(BUILD)

$(BUILD)/uldp.o: $(CORE_SRC) include/uldp.h include/uldp_config.h src/uldp_crc.h src/uldp_wire.h | $(BUILD)
	$(CC) $(CFLAGS) -c $(CORE_SRC) -o $@

$(BUILD)/uldp_udp.o: $(UDP_SRC) include/uldp.h include/uldp_udp.h | $(BUILD)
	$(CC) $(CFLAGS) -c $(UDP_SRC) -o $@

$(BUILD)/libuldp.a: $(BUILD)/uldp.o $(BUILD)/uldp_udp.o
	ar rcs $@ $^

$(BUILD)/test_unit: tests/test_unit.c $(BUILD)/uldp.o | $(BUILD)
	$(CC) $(CFLAGS) tests/test_unit.c $(BUILD)/uldp.o -o $@

$(BUILD)/test_udp_integration: tests/test_udp_integration.c $(BUILD)/uldp.o $(BUILD)/uldp_udp.o | $(BUILD)
	$(CC) $(CFLAGS) tests/test_udp_integration.c $(BUILD)/uldp.o $(BUILD)/uldp_udp.o -o $@

$(BUILD)/bench_uldp: bench/bench_uldp.c $(BUILD)/uldp.o $(BUILD)/uldp_udp.o | $(BUILD)
	$(CC) $(CFLAGS) bench/bench_uldp.c $(BUILD)/uldp.o $(BUILD)/uldp_udp.o -o $@

examples: $(BUILD)/telemetry_server $(BUILD)/telemetry_client $(BUILD)/esp_multi_server $(BUILD)/esp32_accel_server

$(BUILD)/telemetry_server: examples/telemetry_server.c $(BUILD)/uldp.o $(BUILD)/uldp_udp.o | $(BUILD)
	$(CC) $(CFLAGS) examples/telemetry_server.c $(BUILD)/uldp.o $(BUILD)/uldp_udp.o -o $@

$(BUILD)/telemetry_client: examples/telemetry_client.c $(BUILD)/uldp.o $(BUILD)/uldp_udp.o | $(BUILD)
	$(CC) $(CFLAGS) examples/telemetry_client.c $(BUILD)/uldp.o $(BUILD)/uldp_udp.o -o $@

$(BUILD)/esp_multi_server: examples/esp_multi_server.c $(CORE_SRC) $(UDP_SRC) include/uldp.h include/uldp_config.h include/uldp_udp.h | $(BUILD)
	$(CC) $(SRV_ASYM_FLAGS) examples/esp_multi_server.c $(CORE_SRC) $(UDP_SRC) -o $@

$(BUILD)/esp32_accel_server: examples/esp32_accel_server.c $(CORE_SRC) $(UDP_SRC) include/uldp.h include/uldp_config.h include/uldp_udp.h include/uldp_accel_pkt.h | $(BUILD)
	$(CC) $(SRV_100HZ_FLAGS) examples/esp32_accel_server.c $(CORE_SRC) $(UDP_SRC) -o $@

test: $(BUILD)/test_unit $(BUILD)/test_udp_integration
	./$(BUILD)/test_unit
	./$(BUILD)/test_udp_integration

test-san: | $(BUILD)
	$(CC) $(CFLAGS) $(SANFLAGS) tests/test_unit.c $(CORE_SRC) -o $(BUILD)/test_unit_san
	$(CC) $(CFLAGS) $(SANFLAGS) tests/test_udp_integration.c $(CORE_SRC) $(UDP_SRC) -o $(BUILD)/test_udp_san
	./$(BUILD)/test_unit_san
	./$(BUILD)/test_udp_san

test-mcu: | $(BUILD)
	$(CC) $(MCUFLAGS) -c $(CORE_SRC) -o $(BUILD)/uldp_mcu.o
	$(CC) $(MCUFLAGS) tests/test_unit.c $(BUILD)/uldp_mcu.o -o $(BUILD)/test_unit_mcu
	./$(BUILD)/test_unit_mcu
	@echo "--- MCU Tiny Profile Code Size (uldp_mcu.o) ---"
	size $(BUILD)/uldp_mcu.o

test-esp-asym: | $(BUILD)
	$(CC) $(ESP_ASYM_FLAGS) -DROLE_ESP tests/test_esp_asym_peer.c $(CORE_SRC) $(UDP_SRC) -o $(BUILD)/test_asym_esp
	$(CC) $(SRV_ASYM_FLAGS) -DROLE_SRV tests/test_esp_asym_peer.c $(CORE_SRC) $(UDP_SRC) -o $(BUILD)/test_asym_srv
	@./$(BUILD)/test_asym_srv 19123 & SRV_PID=$$!; sleep 0.05; ./$(BUILD)/test_asym_esp 19123; RC=$$?; wait $$SRV_PID; SRV_RC=$$?; exit $$((RC | SRV_RC))
	@echo "ASYMMETRIC ESP <-> SERVER CROSS-PROFILE TEST PASSED!"

test-esp32-100hz: | $(BUILD)
	$(CC) $(ESP32_100HZ_FLAGS) tests/test_esp32_100hz.c $(CORE_SRC) -o $(BUILD)/test_esp32_100hz
	$(CC) $(CFLAGS) tests/test_mknet_c_proto.c -o $(BUILD)/test_mknet_c_proto
	./$(BUILD)/test_esp32_100hz
	./$(BUILD)/test_mknet_c_proto

server: | $(BUILD)
	cd server && go build -ldflags="-s -w" -o ../$(BUILD)/mknet-ingest ./cmd/mknet-ingest

test-server:
	cd server && go test -v -race ./... && go test -bench=. -benchmem ./internal/hub

test-server-node: server
	cd server-node && node --test test/server.test.js

size: $(BUILD)/uldp.o
	@echo "--- Default Profile Code Size (uldp.o) ---"
	size $(BUILD)/uldp.o

bench: $(BUILD)/bench_uldp
	./$(BUILD)/bench_uldp

clean:
	rm -rf $(BUILD)
