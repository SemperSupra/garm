import { writable, readonly } from 'svelte/store';
import { authStore } from './auth.js';

export type MetricsConnectionState = 'connecting' | 'connected' | 'disconnected';

export interface MetricsEntity {
	id: string;
	name: string;
	type: string;
	endpoint: string;
	pool_count: number;
	scale_set_count: number;
	healthy: boolean;
}

export interface MetricsPool {
	id: string;
	provider_name: string;
	os_type: string;
	max_runners: number;
	enabled: boolean;
	repo_name?: string;
	org_name?: string;
	enterprise_name?: string;
	forge_instance_name?: string;
	runner_counts: Record<string, number>;
	runner_status_counts: Record<string, number>;
}

export interface MetricsScaleSet {
	id: number;
	name: string;
	provider_name: string;
	os_type: string;
	max_runners: number;
	enabled: boolean;
	repo_name?: string;
	org_name?: string;
	enterprise_name?: string;
	runner_counts: Record<string, number>;
	runner_status_counts: Record<string, number>;
}

export interface MetricsSnapshot {
	entities: MetricsEntity[];
	pools: MetricsPool[];
	scale_sets: MetricsScaleSet[];
}

// The server publishes a snapshot every 5 seconds. This is a client receipt
// deadline, not proof of the age of the server cache.
const snapshotReceiptTimeout = 15000;

function createMetricsStore() {
	const { subscribe, set } = writable<MetricsSnapshot | null>(null);
	const connectionState = writable<MetricsConnectionState>('disconnected');

	let ws: WebSocket | null = null;
	let reconnectAttempts = 0;
	let maxReconnectAttempts = 50;
	let baseReconnectInterval = 1000;
	let reconnectInterval = 1000;
	let maxReconnectInterval = 30000;
	let reconnectTimeout: number | null = null;
	let networkRecoveryTimeout: number | null = null;
	let authenticated = false;
	let manuallyDisconnected = false;
	let snapshotTimeout: number | null = null;
	let snapshotVersion = 0;

	function clearSnapshot() {
		snapshotVersion++;
		if (snapshotTimeout !== null) {
			clearTimeout(snapshotTimeout);
			snapshotTimeout = null;
		}
		set(null);
	}

	function getWebSocketUrl(): string {
		const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
		const host = window.location.host;
		return `${protocol}//${host}/api/v1/ws/metrics`;
	}

	function connect() {
		if (!authenticated) return;
		if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
			return;
		}

		manuallyDisconnected = false;
		if (reconnectTimeout !== null) {
			clearTimeout(reconnectTimeout);
			reconnectTimeout = null;
		}
		clearSnapshot();
		connectionState.set('connecting');
		ws = null;

		try {
			const socket = new WebSocket(getWebSocketUrl());
			ws = socket;

			const connectionTimeout = setTimeout(() => {
				if (ws === socket && socket.readyState === WebSocket.CONNECTING) {
					socket.close();
				}
			}, 10000);

			socket.onopen = () => {
				clearTimeout(connectionTimeout);
				if (ws !== socket) return;
				reconnectAttempts = 0;
				reconnectInterval = baseReconnectInterval;
				connectionState.set('connected');
			};

			socket.onmessage = (event) => {
				if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
				try {
					const data: MetricsSnapshot = JSON.parse(event.data);
					if (!data || !Array.isArray(data.entities) || !Array.isArray(data.pools) || !Array.isArray(data.scale_sets)) {
						throw new Error('Invalid metrics snapshot envelope');
					}
					if (snapshotTimeout !== null) clearTimeout(snapshotTimeout);
					const version = ++snapshotVersion;
					snapshotTimeout = window.setTimeout(() => {
						if (ws === socket && version === snapshotVersion) clearSnapshot();
					}, snapshotReceiptTimeout);
					set(data);
				} catch {
					clearSnapshot();
					console.error('[MetricsWS] Invalid snapshot');
				}
			};

			function retireSocket() {
				clearTimeout(connectionTimeout);
				if (ws !== socket) return;
				ws = null;
				clearSnapshot();
				connectionState.set('disconnected');
				scheduleReconnect();
			}

			socket.onclose = retireSocket;
			socket.onerror = () => {
				if (ws !== socket) return;
				retireSocket();
				if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
					socket.close();
				}
			};
		} catch (err) {
			connectionState.set('disconnected');
			scheduleReconnect();
			console.error('[MetricsWS] Failed to connect:', err);
		}
	}

	function scheduleReconnect() {
		if (!authenticated || manuallyDisconnected) {
			return;
		}

		if (reconnectTimeout !== null) {
			clearTimeout(reconnectTimeout);
		}

		reconnectAttempts++;

		if (reconnectAttempts > maxReconnectAttempts) {
			reconnectAttempts = 1;
			reconnectInterval = baseReconnectInterval;
		}

		const actualInterval = Math.min(reconnectInterval, maxReconnectInterval);

		reconnectTimeout = window.setTimeout(() => {
			reconnectTimeout = null;
			if (authenticated && !manuallyDisconnected) {
				connect();
				const jitter = Math.random() * 1000;
				reconnectInterval = Math.min(reconnectInterval * 1.5 + jitter, maxReconnectInterval);
			}
		}, actualInterval);
	}

	function disconnect() {
		manuallyDisconnected = true;
		connectionState.set('disconnected');

		if (reconnectTimeout !== null) {
			clearTimeout(reconnectTimeout);
			reconnectTimeout = null;
		}
		if (networkRecoveryTimeout !== null) {
			clearTimeout(networkRecoveryTimeout);
			networkRecoveryTimeout = null;
		}

		const socket = ws;
		ws = null;
		clearSnapshot();
		if (socket) socket.close(1000, 'Manual disconnect');
	}

	// Handle network connectivity changes
	if (typeof window !== 'undefined') {
		window.addEventListener('online', () => {
			if (authenticated && !manuallyDisconnected) {
				if (networkRecoveryTimeout !== null) clearTimeout(networkRecoveryTimeout);
				networkRecoveryTimeout = window.setTimeout(() => {
					networkRecoveryTimeout = null;
					if (authenticated && !manuallyDisconnected && (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING)) {
						reconnectAttempts = 0;
						reconnectInterval = baseReconnectInterval;
						connect();
					}
				}, 2000);
			}
		});

		// Periodic connection check
		setInterval(() => {
			if (authenticated && !manuallyDisconnected) {
				if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
					connect();
				}
			}
		}, 10000);

		authStore.subscribe(({ isAuthenticated }) => {
			if (authenticated === isAuthenticated) return;
			authenticated = isAuthenticated;
			if (authenticated) connect();
			else disconnect();
		});
	}

	return {
		subscribe,
		connect,
		disconnect,
		connectionState: readonly(connectionState)
	};
}

export const metricsStore = createMetricsStore();
