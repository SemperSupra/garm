<script lang="ts">
	import { onMount, onDestroy } from 'svelte';
	import { page } from '$app/state';
	import { goto, replaceState } from '$app/navigation';
	import { garmApi } from '$lib/api/client.js';
	import type { ScaleSet, UpdateScaleSetParams } from '$lib/api/generated/api.js';
	import { resolve } from '$app/paths';
	import UpdateScaleSetModal from '$lib/components/UpdateScaleSetModal.svelte';
	import DeleteModal from '$lib/components/DeleteModal.svelte';
	import InstancesSection from '$lib/components/InstancesSection.svelte';
	import DetailHeader from '$lib/components/DetailHeader.svelte';
	import { websocketStore, type WebSocketEvent } from '$lib/stores/websocket.js';
	import { toastStore } from '$lib/stores/toast.js';
	import type { Instance } from '$lib/api/generated/api.js';
	import { extractAPIError } from '$lib/utils/apiError';
	import { formatDate, getForgeIcon, getEntityName, getEntityType, getEntityUrl } from '$lib/utils/common.js';
	import ForgeTypeCell from '$lib/components/cells/ForgeTypeCell.svelte';

	let scaleSet: ScaleSet | null = null;
	let loading = true;
	let error = '';
	let draftScaleSet: ScaleSet | null = null;
	const editableFields = [
		'id', 'scale_set_id', 'name', 'provider_name', 'repo_id', 'org_id', 'enterprise_id', 'endpoint',
		'image', 'flavor', 'max_runners', 'min_idle_runners', 'runner_bootstrap_timeout',
		'runner_prefix', 'os_type', 'os_arch', 'github-runner-group', 'enabled',
		'enable_shell', 'extra_specs', 'template_id', 'proxy_id'
	] as const satisfies readonly (keyof ScaleSet)[];
	let saving = false;
	let pendingReadback: { id: number; githubId?: number; expected: UpdateScaleSetParams; acknowledged: boolean } | null = null;
	let updateOutcome: 'pending' | 'unavailable' | 'mismatch' | 'observed' | 'ambiguous' | null = null;
	let readbackError = '';
	let mismatchedFields: string[] = [];
	let unverifiedFields: string[] = [];
	let eventRevision = 0;
	let observedEventRevision = 0;
	let streamConnected = false;
	let streamRevision = 0;
	let observedStreamRevision = 0;
	$: streamReadbackRequired = streamRevision !== observedStreamRevision;
	$: eventReadbackRequired = eventRevision !== observedEventRevision;
	$: controlsHeld = saving || !streamConnected || streamReadbackRequired || eventReadbackRequired || updateOutcome === 'pending' ||
		updateOutcome === 'unavailable' || updateOutcome === 'ambiguous' || updateOutcome === 'mismatch';
	$: draftDrifted = draftScaleSet !== null && scaleSet !== null &&
		editableFields.some(field => !sameValue(draftScaleSet?.[field], scaleSet?.[field]));
	$: draftNeedsReadback = streamReadbackRequired || eventReadbackRequired || updateOutcome === 'unavailable';
	$: draftBlockReason = !streamConnected
		? 'Live updates disconnected. Your draft is still here.'
		: updateOutcome === 'pending'
			? 'Checking controller state…'
			: draftNeedsReadback
				? readbackError || 'Read current controller state before saving this draft.'
				: draftDrifted
					? 'Controller settings changed. Your draft is still here. Close this editor and reopen it to edit the current settings.'
					: '';
	let showDeleteModal = false;
	let showDeleteInstanceModal = false;
	let selectedInstance: Instance | null = null;
	let unsubscribeWebsocket: (() => void) | null = null;

	// The controller route accepts unsigned 32-bit decimal IDs.
	$: scaleSetId = /^[0-9]+$/.test(page.params.id ?? '') ? Number(page.params.id) : 0;

	async function loadScaleSet() {
		try {
			if (!Number.isSafeInteger(scaleSetId) || scaleSetId <= 0 || scaleSetId > 0xffffffff) {
				throw new Error('Invalid Scale Set ID.');
			}
			loading = true;
			error = '';
			const id = scaleSetId;
			const readRevision = eventRevision;
			const readStreamRevision = streamRevision;
			scaleSet = await readScaleSet(id);
			observedEventRevision = readRevision;
			observedStreamRevision = readStreamRevision;
			if (page.state?.scaleSetEditId === id) {
				replaceState(page.url.href, { ...page.state, scaleSetEditId: undefined });
				if (eventRevision === readRevision) draftScaleSet = structuredClone(scaleSet);
			}
			
		} catch (err) {
			error = err instanceof Error ? err.message : 'Failed to load scale set';
		} finally {
			loading = false;
			if (scaleSet && streamConnected && streamRevision === 1 && observedStreamRevision === 0) {
				void readControllerState(true);
			}
		}
	}

	function openDraft() {
		if (scaleSet && !controlsHeld) draftScaleSet = structuredClone(scaleSet);
	}

	async function handleUpdate(params: UpdateScaleSetParams) {
		const id = scaleSet?.id;
		if (!id || id !== scaleSetId || !draftScaleSet || draftDrifted || controlsHeld) return;
		saving = true;
		readbackError = '';
		pendingReadback = { id, githubId: scaleSet?.scale_set_id || undefined, expected: structuredClone(params), acknowledged: false };
		try {
			await garmApi.updateScaleSet(id, params);
			pendingReadback.acknowledged = true;
			draftScaleSet = null;
			await readControllerState();
		} catch (err) {
			draftScaleSet = null;
			readbackError = extractAPIError(err);
			updateOutcome = 'ambiguous';
		} finally {
			saving = false;
		}
	}

	async function readControllerState(initial = false) {
		const id = pendingReadback?.id ?? scaleSet?.id;
		if (!id || id !== scaleSetId || updateOutcome === 'pending') return;
		if (!streamConnected) {
			if (pendingReadback) updateOutcome = 'unavailable';
			return;
		}
		const target = pendingReadback ?? { id, githubId: scaleSet?.scale_set_id || undefined, expected: {} };
		const readRevision = eventRevision;
		const readStreamRevision = streamRevision;
		updateOutcome = 'pending';
		readbackError = '';
		mismatchedFields = [];
		unverifiedFields = [];
		try {
			const observed = await readScaleSet(target.id, target.githubId);
			if (streamRevision !== readStreamRevision) {
				updateOutcome = pendingReadback ? 'unavailable' : null;
				return;
			}
			const unknownFields: string[] = [];
			for (const [field, requested] of Object.entries(target.expected)) {
				const result = compareField(observed, field, requested);
				if (result === 'unknown') unknownFields.push(field);
				if (result === 'different') mismatchedFields = [...mismatchedFields, field];
			}
			if (unknownFields.length) {
				unverifiedFields = unknownFields;
				updateOutcome = 'unavailable';
				return;
			}
			scaleSet = observed;
			observedEventRevision = readRevision;
			observedStreamRevision = readStreamRevision;
			updateOutcome = mismatchedFields.length ? 'mismatch' : initial ? null : 'observed';
		} catch (err) {
			readbackError = extractAPIError(err);
			updateOutcome = 'unavailable';
		}
	}

	// Only the versioned ScaleSet response defines these omitted values.
	const omittedValues: Partial<UpdateScaleSetParams> = {
		enabled: false, proxy_id: 0, min_idle_runners: 0, max_runners: 0
	};

	async function readScaleSet(id: number, githubId?: number): Promise<ScaleSet> {
		const { scaleSet: observed, typedFormat } = await garmApi.getScaleSetReadback(id);
		if (observed.id !== id) {
			throw new Error('The controller returned a different Scale Set ID.');
		}
		if (observed.scale_set_id !== undefined &&
			(!Number.isSafeInteger(observed.scale_set_id) || observed.scale_set_id <= 0)) {
			throw new Error('The controller returned an invalid GitHub Scale Set ID.');
		}
		if (githubId !== undefined && observed.scale_set_id !== githubId) {
			throw new Error('The controller reports a different GitHub Scale Set ID.');
		}
		if (typeof observed.name !== 'string' || !observed.name) {
			throw new Error('The controller did not return a Scale Set name.');
		}
		const typedReadback = typedFormat && typeof observed.disable_update === 'boolean' &&
			typeof observed.enable_shell === 'boolean' && typeof observed.state === 'string' &&
			Number.isSafeInteger(observed.generation) && Object.hasOwn(observed, 'status_messages');
		return {
			...(typedReadback ? omittedValues : {}),
			...observed,
			instances: observed.instances ?? []
		};
	}

	function compareField(observed: ScaleSet, field: string, requested: unknown) {
		const key = field === 'runner_group' ? 'github-runner-group' : field;
		const actual = observed[key as keyof ScaleSet];
		if (field === 'extra_specs') {
			if (!isJSONObject(actual) || !isJSONObject(requested)) return 'unknown';
		} else if (typeof requested === 'number') {
			if (!Number.isSafeInteger(requested) || !Number.isSafeInteger(actual) ||
				requested < 0 || (actual as number) < 0 ||
				(field === 'template_id' && (requested === 0 || actual === 0))) return 'unknown';
		} else if (typeof requested === 'string') {
			if (!requested || typeof actual !== 'string' || !actual) return 'unknown';
		} else if (typeof requested !== 'boolean' || typeof actual !== 'boolean') {
			return 'unknown';
		}
		return sameValue(actual, requested) ? 'match' : 'different';
	}

	function isJSONObject(value: unknown): value is object {
		return value !== null && typeof value === 'object' && !Array.isArray(value);
	}

	function fieldNames(fields: string[]): string {
		return fields.map(field => field.replaceAll('_', ' ')).join(', ');
	}

	function sameValue(a: unknown, b: unknown): boolean {
		return a === b || JSON.stringify(a, sortObjectKeys) === JSON.stringify(b, sortObjectKeys);
	}

	function sortObjectKeys(_key: string, value: unknown): unknown {
		if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
		const object = value as Record<string, unknown>;
		return Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]]));
	}

	function useObservedState() {
		if (!streamConnected || streamReadbackRequired || eventReadbackRequired || saving) return;
		pendingReadback = null;
		updateOutcome = null;
		mismatchedFields = [];
	}

	async function handleDelete() {
		if (!scaleSet || controlsHeld) return;
		try {
			await garmApi.deleteScaleSet(scaleSet.id!);
			goto(resolve('/scalesets'));
		} catch (err) {
			const errorMessage = extractAPIError(err);
			toastStore.error(
				'Delete Failed',
				errorMessage
			);
		}
		showDeleteModal = false;
	}

	async function handleDeleteInstance() {
		if (!selectedInstance) return;
		try {
			await garmApi.deleteInstance(selectedInstance.name!);
			toastStore.success(
				'Instance Deleted',
				`Instance ${selectedInstance.name} has been deleted successfully.`
			);
		} catch (err) {
			const errorMessage = extractAPIError(err);
			toastStore.error(
				'Delete Failed',
				errorMessage
			);
		}
		showDeleteInstanceModal = false;
		selectedInstance = null;
	}

	function openDeleteInstanceModal(instance: Instance) {
		selectedInstance = instance;
		showDeleteInstanceModal = true;
	}

	function formatExtraSpecs(extraSpecs: any): string {
		if (!extraSpecs) return '{}';
		try {
			if (typeof extraSpecs === 'string') {
				const parsed = JSON.parse(extraSpecs);
				return JSON.stringify(parsed, null, 2);
			}
			return JSON.stringify(extraSpecs, null, 2);
		} catch (e) {
			return extraSpecs.toString();
		}
	}

	function handleScaleSetEvent(event: WebSocketEvent) {
		
		if (event.operation === 'update') {
			if (event.payload?.id !== scaleSetId) return;
			// A notification invalidates the last observation without
			// replacing its values. Delivery order is not a state revision.
			eventRevision += 1;
			if (!saving && (updateOutcome === 'observed' || updateOutcome === 'mismatch')) {
				pendingReadback = null;
				updateOutcome = null;
			}
		} else if (event.operation === 'delete') {
			const deletedScaleSetId = event.payload.id || event.payload;
			// If this scale set was deleted, redirect to scale sets list
			if (scaleSet && scaleSet.id === deletedScaleSetId) {
				goto(resolve('/scalesets'));
			}
		}
	}

	function handleInstanceEvent(event: WebSocketEvent) {
		
		if (!scaleSet) return;
		
		const instance = event.payload as Instance;
		// Only handle instances that belong to this scale set
		if (instance.scale_set_id !== scaleSet.id) return;

		// Ensure instances array exists
		if (!scaleSet.instances) {
			scaleSet.instances = [];
		}

		if (event.operation === 'create') {
			// Add new instance to the list
			scaleSet.instances = [...scaleSet.instances, instance];
		} else if (event.operation === 'update') {
			// Update existing instance
			scaleSet.instances = scaleSet.instances.map(inst => 
				inst.id === instance.id ? instance : inst
			);
		} else if (event.operation === 'delete') {
			// Remove deleted instance
			const instanceId = instance.id || instance;
			scaleSet.instances = scaleSet.instances.filter(inst => inst.id !== instanceId);
		}
		
		// Force reactivity
		scaleSet = scaleSet;
	}


	onMount(() => {
		const unsubscribeConnection = websocketStore.subscribe(({ connected }) => {
			if (connected === streamConnected) return;
			streamConnected = connected;
			streamRevision += 1;
			if (!connected) showDeleteModal = false;
			if (streamRevision === 1 && scaleSet && !loading) void readControllerState(true);
		});
		loadScaleSet();

		// Subscribe to scaleSet events
		const unsubscribeScaleSet = websocketStore.subscribeToEntity(
			'scaleset',
			['update', 'delete'],
			handleScaleSetEvent
		);

		// Subscribe to instance events
		const unsubscribeInstance = websocketStore.subscribeToEntity(
			'instance',
			['create', 'update', 'delete'],
			handleInstanceEvent
		);

		// Combine unsubscribe functions
		unsubscribeWebsocket = () => {
			unsubscribeConnection();
			unsubscribeScaleSet();
			unsubscribeInstance();
		};
	});

	onDestroy(() => {
		if (unsubscribeWebsocket) {
			unsubscribeWebsocket();
			unsubscribeWebsocket = null;
		}
	});
</script>

<svelte:head>
	<title>{scaleSet ? `${scaleSet.name} - Scale Set Details` : 'Scale Set Details'} - GARM</title>
</svelte:head>

<div class="space-y-6">
	<!-- Breadcrumbs -->
	<nav class="flex" aria-label="Breadcrumb">
		<ol class="inline-flex items-center space-x-1 md:space-x-3">
			<li class="inline-flex items-center">
				<a href={resolve('/scalesets')} class="inline-flex items-center text-sm font-medium text-gray-700 hover:text-blue-600 dark:text-gray-400 dark:hover:text-white">
					<svg class="w-3 h-3 mr-2.5" fill="currentColor" viewBox="0 0 20 20">
						<path d="M10.707 2.293a1 1 0 00-1.414 0l-7 7a1 1 0 001.414 1.414L4 10.414V17a1 1 0 001 1h2a1 1 0 001-1v-2a1 1 0 011-1h2a1 1 0 011 1v2a1 1 0 001 1h2a1 1 0 001-1v-6.586l.293.293a1 1 0 001.414-1.414l-7-7z"/>
					</svg>
					Scale Sets
				</a>
			</li>
			<li>
				<div class="flex items-center">
					<svg class="w-3 h-3 text-gray-400 mx-1" fill="currentColor" viewBox="0 0 20 20">
						<path fill-rule="evenodd" d="M7.293 14.707a1 1 0 010-1.414L10.586 10 7.293 6.707a1 1 0 011.414-1.414l4 4a1 1 0 010 1.414l-4 4a1 1 0 01-1.414 0z" clip-rule="evenodd"/>
					</svg>
					<span class="ml-1 text-sm font-medium text-gray-500 md:ml-2 dark:text-gray-400">
						{scaleSet ? scaleSet.name : 'Loading...'}
					</span>
				</div>
			</li>
		</ol>
	</nav>

	{#if loading}
		<div class="p-6 text-center">
			<div class="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 mx-auto"></div>
			<p class="mt-2 text-sm text-gray-500 dark:text-gray-400">Loading scale set...</p>
		</div>
	{:else if error}
		<div class="rounded-md bg-red-50 dark:bg-red-900 p-4">
			<p class="text-sm font-medium text-red-800 dark:text-red-200">{error}</p>
		</div>
	{:else if scaleSet}
		<!-- Header -->
		<DetailHeader
			title={scaleSet.name || 'Scale Set'}
			subtitle="Scale set for {getEntityName(scaleSet)} ({getEntityType(scaleSet)}) • GitHub Runner Scale Set"
			forgeIcon={getForgeIcon('github')}
			onEdit={openDraft}
			onDelete={() => showDeleteModal = true}
			editDisabled={controlsHeld}
			deleteDisabled={controlsHeld}
		/>

		{#if updateOutcome || eventReadbackRequired || !streamConnected || streamReadbackRequired}
			<section aria-label="Update readback" class="rounded-lg border border-l-4 bg-white p-4 text-sm text-gray-900 dark:bg-gray-800 dark:text-gray-100 {!streamConnected || streamReadbackRequired || eventReadbackRequired || updateOutcome === 'mismatch' || updateOutcome === 'unavailable' || updateOutcome === 'ambiguous'
					? 'border-gray-200 border-l-amber-500 dark:border-gray-700 dark:border-l-amber-400'
					: 'border-gray-200 border-l-gray-400 dark:border-gray-700 dark:border-l-gray-500'}">
				<div role="status" aria-live="polite">
					{#if !streamConnected}
						<p class="text-base font-semibold">Live updates disconnected</p>
						<p class="mt-1">The last controller readback stays visible. Editing is paused.</p>
					{:else if streamReadbackRequired}
						<p class="text-base font-semibold">{streamRevision > 1 ? 'Live updates reconnected' : 'Live updates connected'}</p>
						<p class="mt-1">Read current controller state before editing. Changes may have been missed.</p>
					{/if}
					{#if eventReadbackRequired && updateOutcome !== 'pending'}
						<p class="text-base font-semibold">Scale Set change reported</p>
						<p class="mt-1">The details below are the last controller readback. Read current state before editing.</p>
					{/if}
					{#if updateOutcome === 'pending'}
						<p class="text-base font-semibold">Checking controller state…</p>
					{:else if updateOutcome === 'ambiguous'}
						<p class="text-base font-semibold">Update acknowledgement unavailable</p>
						<p class="mt-1">Read the controller state before trying another change.</p>
					{:else if updateOutcome === 'unavailable'}
						<p class="text-base font-semibold">{unverifiedFields.length ? 'Controller readback incomplete' : 'Controller readback unavailable'}</p>
						<p class="mt-1">The details below are the last available controller state.</p>
						{#if unverifiedFields.length}
							<p class="mt-1">Fields without a usable readback: {fieldNames(unverifiedFields)}.</p>
						{/if}
						{#if mismatchedFields.length}
							<p class="mt-1">Fields with different values: {fieldNames(mismatchedFields)}.</p>
						{/if}
					{:else if updateOutcome === 'mismatch'}
						<p class="text-base font-semibold">{mismatchedFields.length === 1 && mismatchedFields[0] === 'name'
							? 'Controller name differs from the request'
							: 'Controller fields differ from the request'}</p>
						<p class="mt-1">Fields with different values: {fieldNames(mismatchedFields)}.</p>
						{#if mismatchedFields.includes('name')}
						<dl class="mt-2 grid gap-2 sm:grid-cols-2">
							<div class="min-w-0">
								<dt class="text-gray-600 dark:text-gray-300">Requested name</dt>
								<dd class="break-words font-medium">{pendingReadback?.expected.name}</dd>
							</div>
							<div class="min-w-0">
								<dt class="text-gray-600 dark:text-gray-300">Controller readback name</dt>
								<dd class="break-words font-medium">{scaleSet.name}</dd>
							</div>
						</dl>
						{/if}
					{:else if updateOutcome === 'observed'}
						<p class="text-base font-semibold">{pendingReadback?.expected.name !== undefined && Object.keys(pendingReadback.expected).length === 1
							? 'Requested name seen in controller readback'
							: pendingReadback && Object.keys(pendingReadback.expected).length > 0 ? 'Requested fields seen in controller readback' : 'Controller state reloaded'}</p>
					{/if}
					{#if pendingReadback?.acknowledged && updateOutcome !== 'pending'}
						<p class="mt-1">Update acknowledged by the controller. GitHub routing and runner state have no independent readback on this page.</p>
					{:else if pendingReadback && updateOutcome === 'observed'}
						<p class="mt-1">Current controller state is available. The update acknowledgement is still unknown.</p>
					{/if}
					{#if readbackError}
						<p class="mt-1 break-words">{readbackError}</p>
					{/if}
				</div>
				{#if streamConnected && updateOutcome !== 'pending' && (streamReadbackRequired || eventReadbackRequired || updateOutcome === 'unavailable' || updateOutcome === 'ambiguous' || updateOutcome === 'mismatch')}
					<button type="button" class="mt-3 rounded border border-gray-300 px-3 py-2 font-medium focus-visible:outline-2 focus-visible:outline-offset-2 dark:border-gray-600" on:click={() => readControllerState()}>
						Read controller state
					</button>
				{/if}
				{#if updateOutcome === 'mismatch' && streamConnected && !streamReadbackRequired && !eventReadbackRequired}
					<button type="button" class="mt-3 rounded border border-gray-300 px-3 py-2 font-medium focus-visible:outline-2 focus-visible:outline-offset-2 dark:border-gray-600" on:click={useObservedState}>
						Use observed controller state
					</button>
				{/if}
			</section>
		{/if}

		<!-- Scale Set Details -->
		<div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
			<!-- Basic Information -->
			<div class="bg-white dark:bg-gray-800 shadow rounded-lg">
				<div class="px-4 py-5 sm:p-6">
					<h2 class="text-lg font-medium text-gray-900 dark:text-white mb-4">Basic Information</h2>
					<dl class="space-y-4">
						<div>
							<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Controller Scale Set ID</dt>
							<dd class="mt-1 text-sm text-gray-900 dark:text-white">{scaleSet.id}</dd>
						</div>
						{#if scaleSet.scale_set_id}
							<div>
								<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">GitHub Scale Set ID</dt>
								<dd class="mt-1 text-sm text-gray-900 dark:text-white">{scaleSet.scale_set_id}</dd>
							</div>
						{/if}
						<div>
							<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Name</dt>
							<dd class="mt-1 text-sm text-gray-900 dark:text-white font-medium">{scaleSet.name}</dd>
						</div>
						<div>
							<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Provider</dt>
							<dd class="mt-1 text-sm text-gray-900 dark:text-white">{scaleSet.provider_name}</dd>
						</div>
						<div>
							<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Forge Type</dt>
							<dd class="mt-1">
								<ForgeTypeCell item={scaleSet} />
							</dd>
						</div>
						<div>
							<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Image</dt>
							<dd class="mt-1 text-sm text-gray-900 dark:text-white">
								<code class="bg-gray-100 dark:bg-gray-700 px-2 py-1 rounded text-xs">{scaleSet.image}</code>
							</dd>
						</div>
						<div>
							<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Flavor</dt>
							<dd class="mt-1 text-sm text-gray-900 dark:text-white">{scaleSet.flavor}</dd>
						</div>
						<div>
							<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Status</dt>
							<dd class="mt-1">
								<span class="inline-flex px-2 py-1 text-xs font-medium rounded-full {scaleSet.enabled ? 'bg-green-100 dark:bg-green-900 text-green-800 dark:text-green-200' : 'bg-red-100 dark:bg-red-900 text-red-800 dark:text-red-200'}">
									{scaleSet.enabled ? 'Enabled' : 'Disabled'}
								</span>
							</dd>
						</div>
						<div>
							<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Entity</dt>
							<dd class="mt-1">
								<div class="flex items-center space-x-2">
									<span class="inline-flex px-2 py-1 text-xs font-medium rounded-full bg-gray-100 dark:bg-gray-700 text-gray-800 dark:text-gray-200">
										{getEntityType(scaleSet)}
									</span>
									<a href={getEntityUrl(scaleSet)} class="text-sm text-blue-600 dark:text-blue-400 hover:text-blue-500 dark:hover:text-blue-300">
										{getEntityName(scaleSet)}
									</a>
								</div>
							</dd>
						</div>
						<div>
							<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Created At</dt>
							<dd class="mt-1 text-sm text-gray-900 dark:text-white">{formatDate(scaleSet.created_at || '')}</dd>
						</div>
						<div>
							<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Updated At</dt>
							<dd class="mt-1 text-sm text-gray-900 dark:text-white">{formatDate(scaleSet.updated_at|| '')}</dd>
						</div>
					</dl>
				</div>
			</div>

			<!-- Configuration -->
			<div class="bg-white dark:bg-gray-800 shadow rounded-lg">
				<div class="px-4 py-5 sm:p-6">
					<h2 class="text-lg font-medium text-gray-900 dark:text-white mb-4">Configuration</h2>
					<dl class="space-y-4">
						<div>
							<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Max Runners</dt>
							<dd class="mt-1 text-sm text-gray-900 dark:text-white">{scaleSet.max_runners ?? 0}</dd>
						</div>
						<div>
							<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Min Idle Runners</dt>
							<dd class="mt-1 text-sm text-gray-900 dark:text-white">{scaleSet.min_idle_runners ?? 0}</dd>
						</div>
						<div>
							<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Bootstrap Timeout</dt>
							<dd class="mt-1 text-sm text-gray-900 dark:text-white">{scaleSet.runner_bootstrap_timeout ?? 20} minutes</dd>
						</div>
						<!-- Priority is not available in ScaleSet API -->
						<div>
							<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Runner Prefix</dt>
							<dd class="mt-1 text-sm text-gray-900 dark:text-white">{scaleSet.runner_prefix || 'garm'}</dd>
						</div>
						<div>
							<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">OS Type / Architecture</dt>
							<dd class="mt-1 text-sm text-gray-900 dark:text-white">{scaleSet.os_type} / {scaleSet.os_arch}</dd>
						</div>
						<div>
							<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Shell Access</dt>
							<dd class="mt-1">
								<span class="inline-flex px-2 py-1 text-xs font-medium rounded-full {scaleSet.enable_shell ? 'bg-blue-100 dark:bg-blue-900 text-blue-800 dark:text-blue-200' : 'bg-gray-100 dark:bg-gray-700 text-gray-800 dark:text-gray-200'}">
									{scaleSet.enable_shell ? 'Enabled' : 'Disabled'}
								</span>
							</dd>
						</div>
						<div>
							<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Runner Install Template</dt>
							<dd class="mt-1">
								{#if (scaleSet as any).template_name}
									<a href={resolve(`/templates/${(scaleSet as any).template_id}`)} class="text-sm text-blue-600 dark:text-blue-400 hover:text-blue-500 dark:hover:text-blue-300">
										{(scaleSet as any).template_name}
									</a>
								{:else if (scaleSet as any).template_id}
									<a href={resolve(`/templates/${(scaleSet as any).template_id}`)} class="text-sm text-blue-600 dark:text-blue-400 hover:text-blue-500 dark:hover:text-blue-300">
										Template ID: {(scaleSet as any).template_id}
									</a>
								{:else}
									<span class="text-sm text-gray-500 dark:text-gray-400">Default system template</span>
								{/if}
							</dd>
						</div>
						{#if scaleSet['github-runner-group']}
							<div>
								<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">GitHub Runner Group</dt>
								<dd class="mt-1 text-sm text-gray-900 dark:text-white">{scaleSet['github-runner-group']}</dd>
							</div>
						{/if}
						{#if scaleSet.tags && scaleSet.tags.length > 0}
							<div class="col-span-2">
								<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Configured labels</dt>
								<dd class="mt-1 flex flex-wrap gap-2">
									{#each scaleSet.tags as tag}
										<span class="inline-flex items-center px-2 py-1 rounded-full text-xs font-medium bg-blue-100 dark:bg-blue-900 text-blue-800 dark:text-blue-200">
											{tag.name}
										</span>
									{/each}
								</dd>
							</div>
						{/if}
					</dl>
				</div>
			</div>
		</div>


		<!-- Extra Specs -->
		{#if scaleSet.extra_specs}
			<div class="bg-white dark:bg-gray-800 shadow rounded-lg">
				<div class="px-4 py-5 sm:p-6">
					<h2 class="text-lg font-medium text-gray-900 dark:text-white mb-4">Extra Specifications</h2>
					<pre class="bg-gray-100 dark:bg-gray-700 p-4 rounded-md overflow-x-auto text-sm text-gray-900 dark:text-white font-mono">{formatExtraSpecs(scaleSet.extra_specs)}</pre>
				</div>
			</div>
		{/if}

		<!-- Instances -->
		<InstancesSection instances={scaleSet.instances || []} entityType="scaleset" onDeleteInstance={openDeleteInstanceModal} />

	{/if}
</div>

<!-- Modals -->
<!-- Keep the form bound to the snapshot from which its draft was made. -->
{#if draftScaleSet}
	<UpdateScaleSetModal
		pool={draftScaleSet}
		submitting={saving}
		blockedReason={saving ? '' : draftBlockReason}
		canReadController={streamConnected && draftNeedsReadback && updateOutcome !== 'pending' && !saving}
		on:readController={() => readControllerState()}
		on:close={() => draftScaleSet = null}
		on:submit={(e) => handleUpdate(e.detail)}
	/>
{/if}

{#if showDeleteModal && scaleSet}
	<DeleteModal
		title="Delete Scale Set"
		message="Are you sure you want to delete this scale set? This action cannot be undone and will remove all associated runners."
		itemName={`Scale Set ${scaleSet.name} (${getEntityName(scaleSet)})`}
		on:close={() => showDeleteModal = false}
		on:confirm={handleDelete}
	/>
{/if}

{#if showDeleteInstanceModal && selectedInstance}
	<DeleteModal
		title="Delete Instance"
		message="Are you sure you want to delete this instance? This action cannot be undone."
		itemName={selectedInstance.name}
		on:close={() => { showDeleteInstanceModal = false; selectedInstance = null; }}
		on:confirm={handleDeleteInstance}
	/>
{/if}