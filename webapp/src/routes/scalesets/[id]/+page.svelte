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
	let showUpdateModal = false;
	let saving = false;
	let pendingReadback: { id: number; githubId?: number; name?: string; acknowledged: boolean } | null = null;
	let updateOutcome: 'pending' | 'unavailable' | 'mismatch' | 'observed' | 'ambiguous' | null = null;
	let readbackError = '';
	let readbackName: string | undefined;
	let eventRevision = 0;
	let observedEventRevision = 0;
	$: eventReadbackRequired = eventRevision !== observedEventRevision;
	$: controlsHeld = saving || eventReadbackRequired || updateOutcome === 'pending' ||
		updateOutcome === 'unavailable' || updateOutcome === 'ambiguous';
	let showDeleteModal = false;
	let showDeleteInstanceModal = false;
	let selectedInstance: Instance | null = null;
	let unsubscribeWebsocket: (() => void) | null = null;

	$: scaleSetId = parseInt(page.params.id || '0');

	async function loadScaleSet() {
		if (!scaleSetId || isNaN(scaleSetId)) return;
		
		try {
			loading = true;
			error = '';
			const id = scaleSetId;
			const readRevision = eventRevision;
			const observed = await garmApi.getScaleSet(id);
			if (observed.id !== id) {
				throw new Error('The controller returned a different Scale Set ID.');
			}
			scaleSet = { ...observed, instances: observed.instances ?? [] };
			observedEventRevision = readRevision;
			if (page.state?.scaleSetEditId === id) {
				replaceState(page.url.href, { ...page.state, scaleSetEditId: undefined });
				showUpdateModal = eventRevision === readRevision;
			}
			
		} catch (err) {
			error = err instanceof Error ? err.message : 'Failed to load scale set';
		} finally {
			loading = false;
		}
	}

	async function handleUpdate(params: UpdateScaleSetParams) {
		const id = scaleSet?.id;
		if (!id || id !== scaleSetId || saving || controlsHeld) return;
		saving = true;
		readbackError = '';
		pendingReadback = { id, githubId: scaleSet?.scale_set_id || undefined, name: params.name, acknowledged: false };
		try {
			await garmApi.updateScaleSet(id, params);
			pendingReadback.acknowledged = true;
			showUpdateModal = false;
			await readControllerState();
		} catch (err) {
			showUpdateModal = false;
			readbackError = extractAPIError(err);
			updateOutcome = 'ambiguous';
		} finally {
			saving = false;
		}
	}

	async function readControllerState() {
		const id = pendingReadback?.id ?? scaleSet?.id;
		if (!id || id !== scaleSetId || updateOutcome === 'pending') return;
		const target = pendingReadback ?? { id, githubId: scaleSet?.scale_set_id || undefined, name: undefined };
		const readRevision = eventRevision;
		updateOutcome = 'pending';
		readbackError = '';
		readbackName = undefined;
		try {
			const observed = await garmApi.getScaleSet(target.id);
			if (observed.id !== target.id) {
				throw new Error('The controller returned a different Scale Set ID.');
			}
			if (target.githubId !== undefined && observed.scale_set_id !== target.githubId) {
				throw new Error('The controller reports a different GitHub Scale Set ID.');
			}
			scaleSet = { ...observed, instances: observed.instances ?? [] };
			observedEventRevision = readRevision;
			readbackName = observed.name;
			updateOutcome = target.name !== undefined && observed.name !== target.name
				? 'mismatch'
				: 'observed';
		} catch (err) {
			readbackError = extractAPIError(err);
			updateOutcome = 'unavailable';
		}
	}

	async function handleDelete() {
		if (!scaleSet) return;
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
			onEdit={() => showUpdateModal = true}
			onDelete={() => showDeleteModal = true}
			editDisabled={controlsHeld}
			deleteDisabled={controlsHeld}
		/>

		{#if updateOutcome || eventReadbackRequired}
			<section aria-label="Update readback" class="rounded-lg border border-l-4 bg-white p-4 text-sm text-gray-900 dark:bg-gray-800 dark:text-gray-100 {eventReadbackRequired || updateOutcome === 'mismatch' || updateOutcome === 'unavailable' || updateOutcome === 'ambiguous'
					? 'border-gray-200 border-l-amber-500 dark:border-gray-700 dark:border-l-amber-400'
					: 'border-gray-200 border-l-gray-400 dark:border-gray-700 dark:border-l-gray-500'}">
				<div role="status" aria-live="polite">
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
						<p class="text-base font-semibold">Controller readback unavailable</p>
						<p class="mt-1">The details below are the last available controller state.</p>
					{:else if updateOutcome === 'mismatch'}
						<p class="text-base font-semibold">Controller name differs from the request</p>
						<dl class="mt-2 grid gap-2 sm:grid-cols-2">
							<div class="min-w-0">
								<dt class="text-gray-600 dark:text-gray-300">Requested name</dt>
								<dd class="break-words font-medium">{pendingReadback?.name}</dd>
							</div>
							<div class="min-w-0">
								<dt class="text-gray-600 dark:text-gray-300">Controller readback name</dt>
								<dd class="break-words font-medium">{readbackName}</dd>
							</div>
						</dl>
					{:else if updateOutcome === 'observed'}
						<p class="text-base font-semibold">{pendingReadback?.name === undefined ? 'Controller state reloaded' : 'Requested name seen in controller readback'}</p>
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
				{#if updateOutcome !== 'pending' && (eventReadbackRequired || updateOutcome === 'unavailable' || updateOutcome === 'ambiguous' || updateOutcome === 'mismatch')}
					<button type="button" class="mt-3 rounded border border-gray-300 px-3 py-2 font-medium focus-visible:outline-2 focus-visible:outline-offset-2 dark:border-gray-600" on:click={readControllerState}>
						Read controller state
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
{#if showUpdateModal && scaleSet}
	<UpdateScaleSetModal
		pool={scaleSet}
		submitting={saving}
		blockedReason={eventReadbackRequired && !saving ? 'A Scale Set change was reported. Close this editor and read current state before saving.' : ''}
		on:close={() => showUpdateModal = false}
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