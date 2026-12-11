import { writable, get } from 'svelte/store';
import { authStore } from './auth.js';

// Event types that match the websocket API
export type EntityType =
	| 'repository'
	| 'organization'
	| 'enterprise'
	| 'forge_instance'
	| 'pool'
	| 'user'
	| 'instance'
	| 'job'
	| 'controller'
	| 'github_credentials'
	| 'gitea_credentials'
	| 'github_endpoint'
	| 'scaleset'
	| 'template'
	| 'proxy'
	| 'file_object';

export type Operation = 'create' | 'update' | 'delete';

export interface EventFilter {
	'entity-type': EntityType;
	operations: Operation[];
}

export interface FilterMessage {
	'send-everything'?: boolean;
	filters?: EventFilter[];
}

export interface WebSocketEvent {
	'entity-type': EntityType;
	operation: Operation;
	payload: any;
}

export interface WebSocketState {
	connected: boolean;
	connecting: boolean;
	error: string | null;
	lastEvent: WebSocketEvent | null;
}

// Create the websocket store
function createWebSocketStore() {
	const { subscribe, set, update } = writable<WebSocketState>({
		connected: false,
		connecting: false,
		error: null,
		lastEvent: null
	});

	let ws: WebSocket | null = null;
	let reconnectAttempts = 0;
	let maxReconnectAttempts = 50; // Increased for more persistent reconnection
	let baseReconnectInterval = 1000; // Base interval
	let reconnectInterval = 1000; // Current interval
	let maxReconnectInterval = 30000; // Max 30 seconds
	let reconnectTimeout: number | null = null;
	let networkRecoveryTimeout: number | null = null;
	let currentFilters: EventFilter[] = [];
	let authenticated = false;
	let manuallyDisconnected = false;

	// Event callbacks organized by entity type
	const eventCallbacks = new Map<EntityType, ((event: WebSocketEvent) => void)[]>();

	function getWebSocketUrl(): string {
		const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
		const host = window.location.host;
		return `${protocol}//${host}/api/v1/ws/events`;
	}

	function connect() {
		if (!authenticated) return;
		if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
			return;
		}

		manuallyDisconnected = false;
		update(state => ({ ...state, connecting: true, error: null }));

		try {
			const wsUrl = getWebSocketUrl();
			
			// Use cookie authentication - no need for Bearer token in protocol
			const socket = new WebSocket(wsUrl);
			ws = socket;

			// Set connection timeout
			const connectionTimeout = setTimeout(() => {
				if (ws === socket && socket.readyState === WebSocket.CONNECTING) {
					socket.close();
				}
			}, 10000); // 10 second timeout

			socket.onopen = () => {
				clearTimeout(connectionTimeout);
				if (ws !== socket) return;
				reconnectAttempts = 0;
				reconnectInterval = baseReconnectInterval;
				
				update(state => ({ ...state, connected: true, connecting: false, error: null }));

				// Send current filters if any
				if (currentFilters.length > 0) {
					sendFilters(currentFilters);
				}

			};

			socket.onmessage = (event) => {
				if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
				try {
					const data = JSON.parse(event.data);

					// Update the store with the last event
					update(state => ({ ...state, lastEvent: data }));

					// Call registered callbacks for this entity type
					const callbacks = eventCallbacks.get(data['entity-type']) || [];
					callbacks.forEach(callback => {
						try {
							callback(data);
						} catch (err) {
							console.error('[WebSocket] Error in event callback:', err);
						}
					});
				} catch (err) {
					console.error('[WebSocket] Error parsing message:', err);
				}
			};

			socket.onclose = (event) => {
				clearTimeout(connectionTimeout);
				if (ws !== socket) return;
				ws = null;
					
				const errorMessage = event.code !== 1000 ? `Connection closed: ${event.reason || 'Unknown reason'}` : null;
				
				update(state => ({ 
					...state, 
					connected: false, 
					connecting: false,
					error: errorMessage
				}));

				// Server restarts can result in a clean close.
				scheduleReconnect();
			};

			socket.onerror = () => {
				clearTimeout(connectionTimeout);
				if (ws !== socket) return;

				update(state => ({
					...state,
					connected: false,
					connecting: false,
					error: 'WebSocket connection error'
				}));

				// No reconnect here: an error is always followed by a close event,
				// and onclose schedules the reconnect. Scheduling in both places
				// double-advances the backoff.
			};

		} catch (err) {
			update(state => ({ 
				...state, 
				connected: false, 
				connecting: false, 
				error: err instanceof Error ? err.message : 'Failed to connect' 
			}));
		}
	}


	function scheduleReconnect() {
		if (!authenticated || manuallyDisconnected) {
			return;
		}

		if (reconnectTimeout) {
			clearTimeout(reconnectTimeout);
		}

		reconnectAttempts++;
		
		// Reset attempts periodically to allow for long-term reconnection
		if (reconnectAttempts > maxReconnectAttempts) {
			reconnectAttempts = 1;
			reconnectInterval = baseReconnectInterval;
		}

		const actualInterval = Math.min(reconnectInterval, maxReconnectInterval);

		reconnectTimeout = window.setTimeout(() => {
			if (authenticated && !manuallyDisconnected) {
				connect();
				// Exponential backoff with jitter to avoid thundering herd
				const jitter = Math.random() * 1000; // 0-1 second jitter
				reconnectInterval = Math.min(reconnectInterval * 1.5 + jitter, maxReconnectInterval);
			}
		}, actualInterval);
	}

	function sendFilters(filters: EventFilter[]) {
		if (ws && ws.readyState === WebSocket.OPEN) {
			const message: FilterMessage = {
				'send-everything': false,
				filters: filters
			};
			ws.send(JSON.stringify(message));
			currentFilters = [...filters];
		}
	}

	function stopConnection() {
		manuallyDisconnected = true;
		
		if (reconnectTimeout) {
			clearTimeout(reconnectTimeout);
			reconnectTimeout = null;
		}
		if (networkRecoveryTimeout !== null) {
			clearTimeout(networkRecoveryTimeout);
			networkRecoveryTimeout = null;
		}

		const socket = ws;
		ws = null;
		if (socket) socket.close(1000, 'Manual disconnect');

		update(state => ({ 
			...state, 
			connected: false, 
			connecting: false, 
			error: null,
			lastEvent: null
		}));
	}

	function disconnect() {
		eventCallbacks.clear();
		currentFilters = [];
		stopConnection();
	}

	// Handle network connectivity changes
	function handleNetworkChange() {
		if (navigator.onLine && authenticated && !manuallyDisconnected) {
			// Delay reconnection slightly to allow network to stabilize
			if (networkRecoveryTimeout !== null) clearTimeout(networkRecoveryTimeout);
			networkRecoveryTimeout = window.setTimeout(() => {
				networkRecoveryTimeout = null;
				if (authenticated && !manuallyDisconnected && (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING)) {
					reconnectAttempts = 0; // Reset attempts on network recovery
					reconnectInterval = baseReconnectInterval;
					connect();
				}
			}, 2000);
		}
	}

	// Listen for network changes
	if (typeof window !== 'undefined') {
		window.addEventListener('online', handleNetworkChange);
		window.addEventListener('offline', () => {
			if (authenticated) update(state => ({ ...state, error: 'Network offline' }));
		});

		// Periodic check to ensure connection is maintained
		setInterval(() => {
			// Always maintain connection unless manually disconnected
			if (authenticated && !manuallyDisconnected) {
				// If we should be connected but aren't, attempt to reconnect
				if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
					connect();
				}
			}
		}, 10000); // Check every 10 seconds
	}

	// Subscribe to events for a specific entity type
	function subscribeToEntity(entityType: EntityType, operations: Operation[], callback: (event: WebSocketEvent) => void) {
		
		// Add callback to the list for this entity type
		if (!eventCallbacks.has(entityType)) {
			eventCallbacks.set(entityType, []);
		}
		eventCallbacks.get(entityType)!.push(callback);

		// Add or update the filter for this entity type
		const existingFilterIndex = currentFilters.findIndex(f => f['entity-type'] === entityType);
		const newFilter: EventFilter = {
			'entity-type': entityType,
			operations: operations
		};

		if (existingFilterIndex >= 0) {
			// Merge operations with existing filter
			const existingOps = currentFilters[existingFilterIndex].operations;
			newFilter.operations = Array.from(new Set([...existingOps, ...operations]));
			currentFilters[existingFilterIndex] = newFilter;
		} else {
			currentFilters.push(newFilter);
		}

		// Send updated filters if connected
		if (ws && ws.readyState === WebSocket.OPEN) {
			sendFilters(currentFilters);
		}

		// Ensure connection exists (should already be connected via auto-connect)
		if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
			connect();
		}

		// Return unsubscribe function
		return () => {
			const callbacks = eventCallbacks.get(entityType);
			if (callbacks) {
				const index = callbacks.indexOf(callback);
				if (index > -1) {
					callbacks.splice(index, 1);
				}
				
				// If no more callbacks for this entity type, remove the filter
				if (callbacks.length === 0) {
					eventCallbacks.delete(entityType);
					const filterIndex = currentFilters.findIndex(f => f['entity-type'] === entityType);
					if (filterIndex > -1) {
						currentFilters.splice(filterIndex, 1);
						if (ws && ws.readyState === WebSocket.OPEN) {
							sendFilters(currentFilters);
						}
					}
				}
			}
		};
	}

	if (typeof window !== 'undefined') {
		authStore.subscribe(({ isAuthenticated }) => {
			if (authenticated === isAuthenticated) return;
			authenticated = isAuthenticated;
			if (authenticated) connect();
			else stopConnection();
		});
	}

	return {
		subscribe,
		connect,
		disconnect,
		subscribeToEntity
	};
}

export const websocketStore = createWebSocketStore();
