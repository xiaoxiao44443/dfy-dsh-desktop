import { createConnection, createServer, isIPv4, type Socket } from 'node:net'
import { networkInterfaces } from 'node:os'

const PRIVATE_IPV4 = /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/u
const VIRTUAL_INTERFACE = /^(?:vEthernet|VMware|VirtualBox|vboxnet|vmnet|docker|br-|virbr|utun|tun|tap|tailscale|wg\d|zerotier|clash|meta\b)|VPN|虚拟/iu

// DSH binds one concrete interface. Never widen the listener to all interfaces
// or silently move a saved opt-in onto another network.
export function harnessLanAddresses(interfaces = networkInterfaces()): string[] {
  const addresses: string[] = []
  for (const [name, entries] of Object.entries(interfaces)) {
    if (VIRTUAL_INTERFACE.test(name)) continue
    for (const entry of entries ?? []) {
      if (!entry.internal && entry.family === 'IPv4' && isIPv4(entry.address) && PRIVATE_IPV4.test(entry.address)) {
        addresses.push(entry.address)
      }
    }
  }
  return addresses
}

/**
 * Keep the desktop iframe on its original, same-site 127.0.0.1 origin while
 * DSH serves the LAN directly. Only local traffic goes through this listener.
 * The raw stream preserves HTTP Host, cookies, WebSockets and streaming.
 */
export async function listenHarnessLoopback(host: string, port: number): Promise<() => void> {
  const sockets = new Set<Socket>()
  const server = createServer(client => {
    // Bind the outgoing leg locally too, so losing the interface cannot send
    // the desktop's login to a different computer at the old address.
    const upstream = createConnection({ host, port, localAddress: host })
    sockets.add(client)
    sockets.add(upstream)
    const close = (): void => {
      sockets.delete(client)
      sockets.delete(upstream)
      client.destroy()
      upstream.destroy()
    }
    client.on('error', close).on('close', close)
    upstream.on('error', close).on('close', close)
    client.pipe(upstream).pipe(client)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host: '127.0.0.1', port, exclusive: true }, resolve)
  })
  return () => {
    server.close()
    for (const socket of sockets) socket.destroy()
  }
}
