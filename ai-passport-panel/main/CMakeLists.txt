idf_component_register(
    SRCS "main.c"
         "demo_navigation.c"
         "ui_pixel.c"
         "ui_pixel_math.c"
         "demo_display.c"
         "demo_button.c"
         "demo_audio.c"
         "demo_battery.c"
         "demo_radio.c"
         "demo_wifi.c"
         "demo_ble.c"
         "demo_low_power.c"
         # 2026-12-10：足球预测面板（拉 GitHub Pages 的 parlays.json）
         "demo_football.c"
    INCLUDE_DIRS "."
    # json 要用 cJSON（IDF 自带组件），https 要用 esp_http_client + mbedtls
    # 的证书包，所以 REQUIRES 里补 json / esp_http_client / mbedtls
    REQUIRES bsp bt esp_event esp_hw_support esp_netif esp_timer esp_wifi nvs_flash
             json esp_http_client mbedtls
)
