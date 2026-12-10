/**
 * LAN discovery client (link-layer broadcast).
 *
 *   npm run discover
 *
 * Sends "CHAT_DISCOVER" as a UDP datagram to the broadcast address
 * 255.255.255.255:41234. Every host on the same Wi-Fi subnet receives it; the
 * chat server answers with a unicast datagram containing its URLs. This is how
 * a device can find the server without knowing its IP address in advance.
 */
import dgram from 'node:dgram';

const PORT = Number(process.argv[2] || 41234);
const sock = dgram.createSocket('udp4');
const found = new Map();

sock.on('message', (buf, rinfo) => {
  try {
    const info = JSON.parse(buf.toString('utf8'));
    const key = info.urls.join(',');
    if (info.service !== 'csen503-chat' || found.has(key)) return;
    found.set(key, info);
    console.log(`Found chat server at ${rinfo.address}: ${info.urls.join(', ')}`);
  } catch {
    /* not ours */
  }
});

sock.bind(() => {
  sock.setBroadcast(true);
  const msg = Buffer.from('CHAT_DISCOVER');
  console.log(`Broadcasting discovery request on UDP ${PORT}...`);
  sock.send(msg, PORT, '255.255.255.255');
  sock.send(msg, PORT, '127.0.0.1'); // also works when server and client share a machine
  setTimeout(() => {
    if (!found.size) console.log('No server answered (is it running? same Wi-Fi? firewall allowing UDP 41234?)');
    sock.close();
  }, 1500);
});
