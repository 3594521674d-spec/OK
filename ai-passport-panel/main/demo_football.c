// main/demo_football.c —— 足球预测面板（下拉 GitHub Pages 的 JSON，显示串子）
//
// 数据源（公开，不需要 key）：
//   https://3594521674d-spec.github.io/OK/unified-system/parlays.json
//
// 交互：
//   上键短按   上一场
//   下键短按   下一场
//   确定短按   重新拉一次数据
//   确定长按   返回菜单（main.c 统一拦截）
//
// 屏幕 240x320 竖屏，一场比赛占一屏：
//   串子名 / 第几场共几场
//   主队 vs 客队
//   三条概率（主 / 平 / 客）
//   买哪边 + 把握
//   实测（该队命中率 / 联赛命中率）
//
// 依赖：bsp_display（LVGL）、Wi-Fi 走 demo_wifi 已建立的那套，
//       这里自己起 esp_wifi 的 STA 连接，不依赖 demo_wifi 的扫描 UI。
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include "esp_log.h"
#include "esp_wifi.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "nvs_flash.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_http_client.h"
#include "esp_crt_bundle.h"
#include "cJSON.h"
#include "bsp_display.h"
#include "bsp_button.h"
#include "demo.h"
#include "lvgl.h"

static const char *TAG = "football";

#define URL_PARLAYS \
    "https://3594521674d-spec.github.io/OK/unified-system/parlays.json"

#define MAX_LEGS 16
#define BUF_CAP (64 * 1024)

typedef struct {
    char date[16];
    char league[24];
    char home[32];
    char away[32];
    char pick[16];
    char tier[16];
    float prob;
    int ev_team_rate;      // -1 = 无数据
    int ev_team_n;
    int ev_league_rate;
    int ev_league_n;
    int parlay;            // 1 或 2
} leg_t;

static leg_t s_legs[MAX_LEGS];
static int s_n_legs;
static int s_idx;
static lv_obj_t *s_scr;
static lv_obj_t *s_lbl_top;
static lv_obj_t *s_lbl_match;
static lv_obj_t *s_lbl_probs;
static lv_obj_t *s_lbl_pick;
static lv_obj_t *s_lbl_ev;
static volatile bool s_fetching;
static char *s_http_buf;

// ---------------------------------------------------------------- 网络

static char s_wifi_ssid[32];
static char s_wifi_pass[64];

static bool wifi_connect(const char *ssid, const char *pass)
{
    if (!ssid || !ssid[0]) {
        ESP_LOGW(TAG, "没有 Wi-Fi 配置");
        return false;
    }
    esp_err_t err = nvs_flash_init();
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        nvs_flash_erase();
        nvs_flash_init();
    }
    esp_netif_init();
    esp_event_loop_create_default();
    if (!esp_netif_get_handle_from_ifkey("WIFI_STA_DEF")) {
        esp_netif_create_default_wifi_sta();
    }
    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    esp_wifi_init(&cfg);

    wifi_config_t wc = {0};
    strncpy((char *)wc.sta.ssid, ssid, sizeof(wc.sta.ssid) - 1);
    strncpy((char *)wc.sta.password, pass, sizeof(wc.sta.password) - 1);
    wc.sta.threshold.authmode = WIFI_AUTH_WPA2_PSK;

    esp_wifi_set_mode(WIFI_MODE_STA);
    esp_wifi_set_config(WIFI_IF_STA, &wc);
    esp_wifi_start();
    esp_wifi_connect();

    for (int i = 0; i < 60; i++) {          // 最多等 15 秒
        vTaskDelay(pdMS_TO_TICKS(250));
        esp_netif_ip_info_t ip;
        esp_netif_t *netif = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
        if (netif && esp_netif_get_ip_info(netif, &ip) == ESP_OK && ip.ip.addr != 0) {
            ESP_LOGI(TAG, "Wi-Fi 已连上");
            return true;
        }
    }
    ESP_LOGE(TAG, "Wi-Fi 连接超时");
    return false;
}

static esp_err_t http_evt(esp_http_client_event_t *e)
{
    switch (e->event_id) {
    case HTTP_EVENT_ON_DATA:
        if (s_http_buf) {
            size_t used = strlen(s_http_buf);
            size_t room = BUF_CAP - used - 1;
            size_t n = e->data_len < room ? e->data_len : room;
            if (n > 0) {
                memcpy(s_http_buf + used, e->data, n);
                s_http_buf[used + n] = 0;
            }
        }
        break;
    default:
        break;
    }
    return ESP_OK;
}

// ---------------------------------------------------------------- JSON

static void copy_str(char *dst, size_t cap, cJSON *obj, const char *key)
{
    cJSON *v = cJSON_GetObjectItem(obj, key);
    if (cJSON_IsString(v) && v->valuestring) {
        strncpy(dst, v->valuestring, cap - 1);
        dst[cap - 1] = 0;
    } else {
        dst[0] = 0;
    }
}

static void parse_parlay(cJSON *root, const char *key, int parlay_no)
{
    cJSON *arr = cJSON_GetObjectItem(root, key);
    if (!cJSON_IsArray(arr)) {
        return;
    }
    int n = cJSON_GetArraySize(arr);
    for (int i = 0; i < n && s_n_legs < MAX_LEGS; i++) {
        cJSON *it = cJSON_GetArrayItem(arr, i);
        if (!cJSON_IsObject(it)) {
            continue;
        }
        leg_t *L = &s_legs[s_n_legs];
        memset(L, 0, sizeof(*L));
        copy_str(L->date, sizeof(L->date), it, "date");
        copy_str(L->league, sizeof(L->league), it, "league");
        copy_str(L->home, sizeof(L->home), it, "home");
        copy_str(L->away, sizeof(L->away), it, "away");
        copy_str(L->pick, sizeof(L->pick), it, "pick");
        copy_str(L->tier, sizeof(L->tier), it, "tier");
        cJSON *p = cJSON_GetObjectItem(it, "prob");
        L->prob = cJSON_IsNumber(p) ? (float)p->valuedouble : 0.0f;
        L->ev_team_rate = L->ev_league_rate = -1;
        cJSON *et = cJSON_GetObjectItem(it, "ev_team");
        if (cJSON_IsObject(et)) {
            cJSON *r = cJSON_GetObjectItem(et, "rate");
            cJSON *nn = cJSON_GetObjectItem(et, "n");
            if (cJSON_IsNumber(r)) {
                L->ev_team_rate = (int)(r->valuedouble * 100 + 0.5);
            }
            if (cJSON_IsNumber(nn)) {
                L->ev_team_n = nn->valueint;
            }
        }
        cJSON *el = cJSON_GetObjectItem(it, "ev_league");
        if (cJSON_IsObject(el)) {
            cJSON *r = cJSON_GetObjectItem(el, "rate");
            cJSON *nn = cJSON_GetObjectItem(el, "n");
            if (cJSON_IsNumber(r)) {
                L->ev_league_rate = (int)(r->valuedouble * 100 + 0.5);
            }
            if (cJSON_IsNumber(nn)) {
                L->ev_league_n = nn->valueint;
            }
        }
        L->parlay = parlay_no;
        s_n_legs++;
    }
}

static bool fetch_data(void)
{
    if (!s_http_buf) {
        s_http_buf = calloc(1, BUF_CAP);
        if (!s_http_buf) {
            return false;
        }
    }
    s_http_buf[0] = 0;

    esp_http_client_config_t cfg = {
        .url = URL_PARLAYS,
        .event_handler = http_evt,
        .timeout_ms = 15000,
        .crt_bundle_attach = esp_crt_bundle_attach,   // https 必须
    };
    esp_http_client_handle_t cli = esp_http_client_init(&cfg);
    if (!cli) {
        return false;
    }
    esp_http_client_set_header(cli, "User-Agent", "FoloToy-AIPassport/1.0");
    esp_err_t err = esp_http_client_perform(cli);
    int status = esp_http_client_get_status_code(cli);
    esp_http_client_cleanup(cli);

    if (err != ESP_OK || status != 200) {
        ESP_LOGE(TAG, "拉数据失败 err=%s status=%d", esp_err_to_name(err), status);
        return false;
    }

    cJSON *root = cJSON_Parse(s_http_buf);
    if (!root) {
        ESP_LOGE(TAG, "JSON 解析失败");
        return false;
    }
    s_n_legs = 0;
    parse_parlay(root, "parlay1", 1);
    parse_parlay(root, "parlay2", 2);
    cJSON_Delete(root);
    ESP_LOGI(TAG, "拉到 %d 场", s_n_legs);
    return s_n_legs > 0;
}

// ---------------------------------------------------------------- 界面

static void render(void)
{
    if (!bsp_lvgl_lock(200)) {
        return;
    }
    if (s_n_legs == 0) {
        lv_label_set_text(s_lbl_top, "没有数据\n按确定键重试");
        lv_label_set_text(s_lbl_match, "");
        lv_label_set_text(s_lbl_probs, "");
        lv_label_set_text(s_lbl_pick, "");
        lv_label_set_text(s_lbl_ev, "");
        bsp_lvgl_unlock();
        return;
    }
    if (s_idx < 0) {
        s_idx = 0;
    }
    if (s_idx >= s_n_legs) {
        s_idx = s_n_legs - 1;
    }
    const leg_t *L = &s_legs[s_idx];
    char buf[128];

    snprintf(buf, sizeof(buf), "串%c  第 %d/%d 场  %s",
             L->parlay == 1 ? '一' : '二', s_idx + 1, s_n_legs, L->league);
    lv_label_set_text(s_lbl_top, buf);

    snprintf(buf, sizeof(buf), "%s\nvs\n%s", L->home, L->away);
    lv_label_set_text(s_lbl_match, buf);

    // 三条概率：parlays.json 里只有买边概率，认准的那条
    snprintf(buf, sizeof(buf), "买%s  %.1f%%", L->pick, L->prob * 100.0f);
    lv_label_set_text(s_lbl_pick, buf);

    if (L->tier[0]) {
        lv_label_set_text(s_lbl_probs, L->tier);
    } else {
        lv_label_set_text(s_lbl_probs, "");
    }

    if (L->ev_team_rate >= 0) {
        snprintf(buf, sizeof(buf), "实测 %d%%（%d场）  %s%d%%",
                 L->ev_team_rate, L->ev_team_n, L->league,
                 L->ev_league_rate >= 0 ? L->ev_league_rate : 0);
    } else {
        snprintf(buf, sizeof(buf), "实测 样本不足  %s", L->league);
    }
    lv_label_set_text(s_lbl_ev, buf);

    bsp_lvgl_unlock();
}

static lv_obj_t *mk_label(lv_obj_t *parent, int y, const lv_font_t *font,
                          uint32_t color, lv_text_align_t align)
{
    lv_obj_t *l = lv_label_create(parent);
    lv_obj_set_width(l, 220);
    lv_obj_align(l, align == LV_TEXT_ALIGN_CENTER ? LV_ALIGN_TOP_MID
                                                  : LV_ALIGN_TOP_LEFT,
                 align == LV_TEXT_ALIGN_CENTER ? 0 : 10, y);
    lv_obj_set_style_text_align(l, align, 0);
    // 2026-12-10：队名/联赛名是中文，必须指定含中文的字体，
    // 否则默认 Montserrat 会把汉字画成方块。sdkconfig.defaults 里
    // 已打开 CONFIG_LV_FONT_SOURCE_HAN_SANS_SC_16_CJK。
    lv_obj_set_style_text_font(l, font ? font : &lv_font_source_han_sans_sc_16_cjk, 0);
    lv_obj_set_style_text_color(l, lv_color_hex(color), 0);
    return l;
}

void demo_football_enter(void)
{
    s_idx = 0;
    s_n_legs = 0;

    if (!bsp_lvgl_lock(500)) {
        return;
    }
    s_scr = lv_obj_create(NULL);
    lv_obj_set_style_bg_color(s_scr, lv_color_hex(0x0b0e13), 0);
    lv_obj_set_style_bg_opa(s_scr, LV_OPA_COVER, 0);

    s_lbl_top = mk_label(s_scr, 10, NULL, 0x8a94a6, LV_TEXT_ALIGN_CENTER);
    s_lbl_match = mk_label(s_scr, 60, NULL, 0xffffff, LV_TEXT_ALIGN_CENTER);
    s_lbl_probs = mk_label(s_scr, 170, NULL, 0xd4a94e, LV_TEXT_ALIGN_CENTER);
    s_lbl_pick = mk_label(s_scr, 200, NULL, 0x4ea3d4, LV_TEXT_ALIGN_CENTER);
    s_lbl_ev = mk_label(s_scr, 245, NULL, 0x6b7484, LV_TEXT_ALIGN_CENTER);

    lv_label_set_text(s_lbl_top, "正在连接 Wi-Fi…");
    lv_scr_load(s_scr);
    bsp_lvgl_unlock();

    // 后台拉数据
    s_fetching = true;
    if (wifi_connect(s_wifi_ssid, s_wifi_pass)) {
        if (fetch_data()) {
            render();
        } else {
            bsp_lvgl_lock(200);
            lv_label_set_text(s_lbl_top, "拉数据失败\n按确定键重试");
            bsp_lvgl_unlock();
        }
    } else {
        bsp_lvgl_lock(200);
        lv_label_set_text(s_lbl_top, "Wi-Fi 连不上\n检查配置");
        bsp_lvgl_unlock();
    }
    s_fetching = false;
}

void demo_football_exit(void)
{
    if (s_scr && bsp_lvgl_lock(300)) {
        lv_obj_del(s_scr);
        s_scr = NULL;
        bsp_lvgl_unlock();
    }
}

void demo_football_key(bsp_btn_t btn, bsp_btn_ev_t ev)
{
    if (ev != BSP_BTN_EVT_PRESS) {
        return;
    }
    if (btn == BSP_BTN_UP) {
        if (s_idx > 0) {
            s_idx--;
            render();
        }
    } else if (btn == BSP_BTN_DOWN) {
        if (s_idx + 1 < s_n_legs) {
            s_idx++;
            render();
        }
    } else if (btn == BSP_BTN_OK) {
        if (s_fetching) {
            return;
        }
        s_fetching = true;
        bsp_lvgl_lock(200);
        lv_label_set_text(s_lbl_top, "正在刷新…");
        bsp_lvgl_unlock();
        if (fetch_data()) {
            s_idx = 0;
        }
        render();
        s_fetching = false;
    }
}

void demo_football_start(void)
{
}

void demo_football_stop(void)
{
}

// Wi-Fi 配置入口：默认留空，需要你在下面填自己家的 Wi-Fi。
// 更稳的做法是走官方的 BLE 配网（BLUFI），这里先用编译期写入，
// 方便你先跑通看效果。
void demo_football_set_wifi(const char *ssid, const char *pass)
{
    strncpy(s_wifi_ssid, ssid ? ssid : "", sizeof(s_wifi_ssid) - 1);
    strncpy(s_wifi_pass, pass ? pass : "", sizeof(s_wifi_pass) - 1);
}
