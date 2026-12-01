/**
 * Network / link layer helpers: how devices on the LAN find the server.
 *
 * 1. LAN addresses: we list every non-internal IPv4 address of the laptop
 *    (e.g. 192.168.1.23 on the Wi-Fi adapter). Phones on the same Wi-Fi subnet
 *    reach it directly - the access point bridges them at layer 2, so no
 *    routing or port-forwarding is involved.
 * 2. QR code: printed in the terminal so a phone can open http://<ip>:<port>
 *    without typing the address.
 * 3. UDP broadcast discovery: the server listens on UDP port 41234. A client
 *    that does not know the server's IP sends "CHAT_DISCOVER" to the subnet
 *    broadcast address (255.255.255.255); the server answers (unicast) with its
 *    URLs. Browsers cannot send UDP, so this is used by the CLI tools
 *    (bench/discover.js) - it demonstrates link-layer broadcast discovery.
 */
import dgram from 'node:dgram';
import os from 'node:os';

export function lanAddresses() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ iface: name, address: a.address, netmask: a.netmask, mac: a.mac });
    }
  }
  return out;
}

export const DISCOVER_REQUEST = 'CHAT_DISCOVER';

export function startDiscoveryResponder({ port, httpPort, log }) {
  if (!port) return { close() {} };
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  sock.on('message', (buf, rinfo) => {
    if (buf.toString('utf8').trim() !== DISCOVER_REQUEST) return;
    const reply = JSON.stringify({
      service: 'csen503-chat',
      port: httpPort,
      urls: lanAddresses().map((a) => `http://${a.address}:${httpPort}`),
    });
    sock.send(reply, rinfo.port, rinfo.address);
    log(`discovery request from ${rinfo.address}:${rinfo.port} answered`);
  });
  sock.on('error', (err) => {
    log(`UDP discovery disabled (${err.message})`);
    sock.close();
  });
  sock.bind(port, () => {
    try {
      sock.setBroadcast(true);
    } catch {
      /* ignore */
    }
  });
  return { close: () => sock.close() };
}
