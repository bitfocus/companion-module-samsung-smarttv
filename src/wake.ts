import { createSocket } from 'node:dgram'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'

const LIMITED_BROADCAST = '255.255.255.255'

const MAC_PATTERN =
	/^([0-9a-f]{2})[:-]?([0-9a-f]{2})[:-]?([0-9a-f]{2})[:-]?([0-9a-f]{2})[:-]?([0-9a-f]{2})[:-]?([0-9a-f]{2})$/i

/** Accepts `AA:BB:CC:DD:EE:FF`, `AA-BB-CC-DD-EE-FF` or `AABBCCDDEEFF`. */
export function parseMacAddress(mac: string): Buffer | null {
	const match = MAC_PATTERN.exec(mac.trim())
	if (!match) return null
	return Buffer.from(match.slice(1).map((byte) => parseInt(byte, 16)))
}

export function buildMagicPacket(mac: Buffer): Buffer {
	return Buffer.concat([Buffer.alloc(6, 0xff), ...Array<Buffer>(16).fill(mac)])
}

function ipv4ToInt(address: string): number {
	return address.split('.').reduce((value, octet) => ((value << 8) | Number(octet)) >>> 0, 0)
}

function intToIpv4(value: number): string {
	return [24, 16, 8, 0].map((shift) => (value >>> shift) & 0xff).join('.')
}

/**
 * Finds the broadcast address of the local network `host` is on, which the OS routes to that network. It sends
 * 255.255.255.255 out of a single interface, usually the one with the default route, so on a computer with several
 * networks that can miss the TV. It is still the fallback for a TV that isn't on a directly connected network.
 */
export function getBroadcastAddress(host: string): string {
	if (!isIPv4(host)) return LIMITED_BROADCAST
	const hostInt = ipv4ToInt(host)

	let bestMask = 0
	for (const { family, address, netmask } of Object.values(networkInterfaces()).flatMap((list) => list ?? [])) {
		if (family !== 'IPv4') continue
		const mask = ipv4ToInt(netmask)
		// /31 and /32 networks (point-to-point links, some VPNs) have no broadcast address
		if (mask >= 0xfffffffe) continue
		const sameNetwork = (hostInt & mask) === (ipv4ToInt(address) & mask)
		// Like the routing table, prefer the most specific network when several overlap
		if (sameNetwork && mask > bestMask) bestMask = mask
	}
	return bestMask ? intToIpv4(hostInt | ~bestMask) : LIMITED_BROADCAST
}

/**
 * Broadcasts Wake-on-LAN magic packets; several are sent since UDP broadcasts can be dropped. They can't be sent to
 * the TV's own IP address, because a TV that is off doesn't answer ARP.
 */
export async function sendWakeOnLan(
	mac: string,
	broadcastAddress: string,
	packets = 10,
	intervalMs = 100,
): Promise<void> {
	const macBytes = parseMacAddress(mac)
	if (!macBytes) throw new Error(`Invalid MAC address: ${mac}`)
	const packet = buildMagicPacket(macBytes)

	const socket = createSocket('udp4')
	try {
		await new Promise<void>((resolve, reject) => {
			socket.once('error', reject)
			socket.bind(() => {
				socket.setBroadcast(true)
				resolve()
			})
		})
		for (let i = 0; i < packets; i++) {
			// Keep sending to 255.255.255.255 too, so that setups which rely on it still work. Errors are ignored because
			// this can fail when there is no default route.
			if (broadcastAddress !== LIMITED_BROADCAST) socket.send(packet, 9, LIMITED_BROADCAST, () => {})
			await new Promise<void>((resolve, reject) => {
				socket.send(packet, 9, broadcastAddress, (err) => (err ? reject(err) : resolve()))
			})
			if (i < packets - 1) await new Promise((resolve) => setTimeout(resolve, intervalMs))
		}
	} finally {
		socket.close()
	}
}
