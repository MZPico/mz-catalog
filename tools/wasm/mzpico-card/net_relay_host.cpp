// The card's NET link (multiplayer over the relay) with a host that owns the
// socket.
//
// The firmware's src/net_relay.cpp is two halves: core 1's side (the queues
// the Unicard device talks to: net_relay_open/push/pop/...) and core 0's, an
// lwIP WebSocket client. This file takes the first half as it is - it is
// included, so the queues, the "input" line records and the open/close
// handshake between the cores are the firmware's own - and plays core 0
// itself: what the firmware would send to the socket goes into a queue the
// host empties (mzpico_card_net_pop), and what the host's socket delivers
// comes back through mzpico_card_net_event. In the browser the host is the
// page, which has the WebSocket to the relay.
//
// Everything of the firmware's runs on one thread here (the emulation
// thread, inside the card's port accesses: mzpico_net_pump); the host's two
// functions may be called from another and only touch the two queues below.
//
// Without a host (mzpico_card_net_enable never called: the native build) an
// open is answered at once as the firmware answers a relay it cannot reach.
#define NET_RELAY_HOST_TEST 1     // net_relay.cpp without lwIP: linked, no poll of its own, the statics in reach
#include "net_relay.cpp"
#include <mutex>
#include <string>
#include <deque>

static bool g_host_on = false;
static std::mutex g_host_mx;
static std::deque<std::string> g_host_out;                 // to the host: "O<id>\t<path>", "S<id>\t<line>", "C<id>"
static std::deque<std::pair<uint32_t, std::string>> g_host_in;   // from the host: the socket's id, "o" opened / "c" closed / "l<line>"
static uint32_t g_host_id = 0;       // the socket of the current open (g_open_ack when it started), 0: none
static int g_host_state = 0;         // 0 none, 1 connecting, 2 open

static void host_put(char op, uint32_t id, const char* text) {
    std::lock_guard<std::mutex> l(g_host_mx);
    g_host_out.push_back(std::string(1, op) + std::to_string(id) + (text ? "\t" + std::string(text) : ""));
}

// a frame net_relay_drain built for the socket (net_ws_frame: masked text): its line to the host
static bool host_send(const uint8_t* f, unsigned len) {
    if (len < 6) return true;
    unsigned n = f[1] & 0x7f, h = 2;
    if (n == 126) { if (len < 8) return true; n = (f[2] << 8) | f[3]; h = 4; }
    if (h + 4 + n > len) return true;
    std::string line(n, 0);
    for (unsigned i = 0; i < n; i++) line[i] = (char)(f[h + 4 + i] ^ f[h + (i & 3)]);
    host_put('S', g_host_id, line.c_str());
    return true;
}

static void host_drop() {            // the host's socket, if any, is no longer ours
    if (g_host_state) host_put('C', g_host_id, nullptr);
    g_host_state = 0; g_host_id = 0; g_socket_open = false;
}

static void host_start() {           // as ws_start
    host_drop();
    in_mark(g_open_ack);
    if (!g_host_on) { in_line("{\"op\":\"error\",\"code\":9,\"text\":\"relay unreachable\"}"); return; }
    g_host_id = g_open_ack; g_host_state = 1;
    host_put('O', g_host_id, g_req[g_open_ack & 1].path);
}

static void host_close() {           // as ws_close: a LEAVE's line goes out before the close
    if (g_host_state == 2) net_relay_drain(host_send);
    host_drop();
}

// On the emulation thread, at every access of the card's ports.
void mzpico_net_pump() {
    link_control(host_start, host_close);
    std::deque<std::pair<uint32_t, std::string>> in;
    { std::lock_guard<std::mutex> l(g_host_mx); in.swap(g_host_in); }
    for (auto& e : in) {
        if (e.first != g_host_id || !g_host_state || e.second.empty()) continue;      // an older socket's
        switch (e.second[0]) {
        case 'o': if (g_host_state == 1) { g_host_state = 2; g_socket_open = true; } break;
        case 'l': if (g_host_state == 2) in_line(e.second.c_str() + 1); break;
        case 'c':                                                                     // as ws_err / a close frame
            in_line(g_host_state == 2 ? "{\"op\":\"link\",\"linked\":0}" : "{\"op\":\"error\",\"code\":9,\"text\":\"relay unreachable\"}");
            g_host_state = 0; g_host_id = 0; g_socket_open = false;
            break;
        }
    }
    if (g_host_state == 2 && (g_first_due || g_out.head != g_out.tail)) net_relay_drain(host_send);
}

// ---- the host's side (any one thread) ----
extern "C" void mzpico_card_net_enable(int on) { g_host_on = on != 0; }

// The next thing for the host to do, "" when there is none (the text is good
// until the next call): "O<id>\t<path>" open a socket to the relay at this
// path ("/net?game=..."), "S<id>\t<line>" send a line on it, "C<id>" close it.
extern "C" const char* mzpico_card_net_pop(void) {
    static std::string cur;
    std::lock_guard<std::mutex> l(g_host_mx);
    if (g_host_out.empty()) return "";
    cur = g_host_out.front(); g_host_out.pop_front();
    return cur.c_str();
}

// What the host's socket <id> did: what 0 = it is open, 1 = a line arrived
// (text), 2 = it closed or could not be opened.
extern "C" void mzpico_card_net_event(unsigned id, int what, const char* text) {
    std::lock_guard<std::mutex> l(g_host_mx);
    g_host_in.emplace_back(id, what == 0 ? "o" : what == 1 ? "l" + std::string(text ? text : "") : "c");
}
