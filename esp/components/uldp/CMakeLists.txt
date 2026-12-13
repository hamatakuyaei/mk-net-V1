# Drop-in ESP-IDF component for ULDP on ESP32 (original)
# Default profile: 100 Hz 3-axis accelerometer + custom binary uplink (~5.2 KB RAM/conn)
#   TX = 16 slots x 256 B (160 ms uplink buffer @ 100 Hz, fits accel + up to 236 B extra binary)
#   RX =  4 slots x  64 B (lightweight Server -> ESP32 control commands)
idf_component_register(
    SRCS
        "../../../src/uldp.c"
        "../../../src/uldp_esp.c"
    INCLUDE_DIRS
        "../../../include"
    REQUIRES
        lwip
        esp_timer
)

target_compile_definitions(${COMPONENT_LIB} PUBLIC
    ULDP_TX_WINDOW_SIZE=16
    ULDP_TX_MAX_PAYLOAD=256
    ULDP_RX_WINDOW_SIZE=4
    ULDP_RX_MAX_PAYLOAD=64
    ULDP_CRC_TINY_TABLE=1
)
