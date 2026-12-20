import dgram from 'node:dgram';
import { createHmac } from 'node:crypto';
import { networkInterfaces } from 'node:os';

export const DISCOVERY_PORT = 39783;
export const DISCOVERY_PROTOCOL = 'meiju-lan-v1';

// No PIN, token, save, or management endpoint is broadcast. Paired clients
// authenticate replies before sending their bearer token to a new IP.
export async function startDiscovery({ port = DISCOVERY_PORT, servicePort, serverId, store }) {
  const socket = dgram.createSocket('udp4'), recent = new Map();
  socket.on('message', (bytes, peer) => {
    if (bytes.length > 512) return;
    let request; try { request = JSON.parse(bytes.toString('utf8')); } catch { return; }
    if (!request || request.protocol !== DISCOVERY_PROTOCOL || !/^[a-f0-9]{32}$/.test(request.nonce || '')) return;
    const now = Date.now();
    if (now - (recent.get(peer.address) || 0) < 250) return;
    if (recent.size > 1024) recent.clear();
    recent.set(peer.address, now);
    const device = typeof request.deviceId === 'string' && /^[a-f0-9-]{36}$/.test(request.deviceId) ? store.get('device', request.deviceId) : null;
    // Bind proofs to the receiving address too: another LAN host must not be
    // able to relay a genuine reply and collect a token at its own IP.
    const proofs = {};
    if (device) for (const iface of Object.values(networkInterfaces()).flat().slice(0, 16)) {
      if (iface.family === 'IPv4') proofs[iface.address] = createHmac('sha256', device.tokenHash).update(`${request.nonce}:${serverId}:${iface.address}:${servicePort}`).digest('hex');
    }
    const reply = Buffer.from(JSON.stringify({ protocol: DISCOVERY_PROTOCOL, nonce: request.nonce, port: servicePort, serverId, proofs }));
    socket.send(reply, peer.port, peer.address, () => {});
  });
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(port, '0.0.0.0', resolve);
  }).catch(error => { socket.close(); throw error; });
  socket.removeAllListeners('error'); socket.on('error', () => {});
  return socket;
}
