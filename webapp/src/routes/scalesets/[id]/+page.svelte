<script lang="ts">
	import { onMount, onDestroy } from 'svelte';
	import { page } from '$app/state';
	import { goto } from '$app/navigation';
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
	let showDeleteModal = false;
	let showDeleteInstanceModal = false;
	let selectedInstance: Instance | null = null;
	let unsubscribeWebsocket: (() => void) | null = null;
	type UpdateState = 'idle' | 'pending' | 'acknowledged' | 'verified' | 'unknown';
	let updateState: UpdateState = 'idle';
	let updateStatusMessage = '';
	let submittedSettings: UpdateScaleSetParams | null = null;
	let conflictingEvent = false;
	let verificationToast: string | undefined;

	function clearVerificationToast() {
		if (verificationToast) toastStore.remove(verificationToast);
		verificationToast = undefined;
	}

	const conflictMessage = 'A conflicting scale set event arrived. Refresh this page to reconcile the controller settings.';
	let lastRequestedScaleSetId: number | null = null;
	let loadRequestSequence = 0;

	function routeId(value: string | undefined) {
		const id = Number(value);
		return Number.isSafeInteger(id) && id > 0 && String(id) === value ? id : 0;
	}

	$: scaleSetId = routeId(page.params.id);
	$: actionsBlocked = updateState !== 'idle' && updateState !== 'verified';
	$: if (scaleSetId !== lastRequestedScaleSetId) {
		lastRequestedScaleSetId = scaleSetId;
		const requestSequence = ++loadRequestSequence;
		clearVerificationToast();
		scaleSet = null;
		error = '';
		showUpdateModal = false;
		showDeleteModal = false;
		showDeleteInstanceModal = false;
		selectedInstance = null;
		submittedSettings = null;
		conflictingEvent = false;
		updateState = 'idle';
		updateStatusMessage = '';
		if (Number.isInteger(scaleSetId) && scaleSetId > 0) {
			void loadScaleSet(scaleSetId, requestSequence);
		} else {
			loading = false;
			error = 'Invalid scale set ID';
		}
	}

	function requireScaleSetIdentity(observed: ScaleSet, expectedId: number) {
		if (observed?.id !== expectedId) {
			throw new Error('The controller returned a different or missing scale set ID.');
		}
	}

	async function loadScaleSet(requestedScaleSetId: number, requestSequence: number) {
		loading = true;
		error = '';
		try {
			const loadedScaleSet = await garmApi.getScaleSet(requestedScaleSetId);
			if (requestSequence !== loadRequestSequence || requestedScaleSetId !== scaleSetId) return;
			requireScaleSetIdentity(loadedScaleSet, requestedScaleSetId);
			scaleSet = loadedScaleSet;
			// Ensure instances array always exists for websocket updates
			if (!scaleSet.instances) {
				scaleSet.instances = [];
			}
		} catch (err) {
			if (requestSequence !== loadRequestSequence || requestedScaleSetId !== scaleSetId) return;
			error = err instanceof Error ? err.message : 'Failed to load scale set';
		} finally {
			if (requestSequence === loadRequestSequence && requestedScaleSetId === scaleSetId) {
				loading = false;
			}
		}
	}

	function valuesMatch(expected: unknown, actual: unknown): boolean {
		if (Object.is(expected, actual)) return true;
		if (!expected || !actual || typeof expected !== 'object' || typeof actual !== 'object') return false;
		if (Array.isArray(expected) || Array.isArray(actual)) {
			return Array.isArray(expected) && Array.isArray(actual) && expected.length === actual.length &&
				expected.every((value, index) => valuesMatch(value, actual[index]));
		}
		const expectedRecord = expected as Record<string, unknown>;
		const actualRecord = actual as Record<string, unknown>;
		const expectedKeys = Object.keys(expectedRecord).sort();
		const actualKeys = Object.keys(actualRecord).sort();
		return expectedKeys.length === actualKeys.length &&
			expectedKeys.every((key, index) => key === actualKeys[index] && valuesMatch(expectedRecord[key], actualRecord[key]));
	}

	function updateMatchesReadback(params: UpdateScaleSetParams, observed: ScaleSet): boolean {
		return Object.entries(params).every(([key, expected]) => {
			const observedKey = key === 'runner_group' ? 'github-runner-group' : key;
			const actual = (observed as unknown as Record<string, unknown>)[observedKey];
			if (key === 'enable_shell') {
				return Boolean(expected) === Boolean(actual);
			}
			if (key === 'proxy_id' && expected === 0) {
				return actual === undefined || actual === null || actual === 0;
			}
			return valuesMatch(expected, actual);
		});
	}

	async function handleUpdate(params: UpdateScaleSetParams) {
		if (!scaleSet || scaleSet.id !== routeId(page.params.id) ||
			(updateState !== 'idle' && updateState !== 'verified')) return;
		const submittedScaleSetId = scaleSet.id!;
		const routeRequestSequence = loadRequestSequence;
		const isCurrentRoute = () => submittedScaleSetId === routeId(page.params.id) && routeRequestSequence === loadRequestSequence;
		clearVerificationToast();
		const scaleSetName = scaleSet.name || 'Scale Set';
		updateState = 'pending';
		submittedSettings = params;
		conflictingEvent = false;
		updateStatusMessage = 'Sending the update to the GARM controller…';
		try {
			await garmApi.updateScaleSet(submittedScaleSetId, params);
			if (!isCurrentRoute()) return;
			updateState = 'acknowledged';
			updateStatusMessage = 'GARM accepted the update. Checking the controller readback…';
			const refreshedScaleSet = await garmApi.getScaleSet(submittedScaleSetId);
			if (!isCurrentRoute()) return;
			requireScaleSetIdentity(refreshedScaleSet, submittedScaleSetId);
			// A GET and a stream event have no shared ordering guarantee.
			if (conflictingEvent) throw new Error(conflictMessage);
			if (!updateMatchesReadback(params, refreshedScaleSet)) {
				throw new Error('The controller readback does not yet match the submitted settings.');
			}
			scaleSet = refreshedScaleSet;
			if (!scaleSet.instances) scaleSet.instances = [];
			error = '';
			updateState = 'verified';
			const verifiedScaleSetName = refreshedScaleSet.name || scaleSetName;
			updateStatusMessage = `GARM controller readback verified for ${verifiedScaleSetName}. This does not verify forge routing or TrueNAS runtime state.`;
			verificationToast = toastStore.success(
				'Scale Set Update Verified',
				`GARM controller readback matches the submitted settings for ${verifiedScaleSetName}.`
			);
		} catch (err) {
			if (!isCurrentRoute()) return;
			updateState = 'unknown';
			updateStatusMessage = `Update outcome unknown. GARM did not provide a confirmed controller readback; the displayed settings may be stale. Refresh this page before submitting another update. Details: ${extractAPIError(err)}`;
			toastStore.warning('Update Outcome Unknown', updateStatusMessage);
		} finally {
			if (isCurrentRoute()) showUpdateModal = false;
		}
	}

	async function handleDelete() {
		if (!scaleSet || scaleSet.id !== routeId(page.params.id) || actionsBlocked) return;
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
		if (!selectedInstance || !scaleSet || scaleSet.id !== routeId(page.params.id) || actionsBlocked) return;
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
		if (actionsBlocked) return;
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
			const updatedScaleSet = event.payload as ScaleSet;
			// Only update if this is the scale set we're viewing
			if (scaleSet && updatedScaleSet?.id === scaleSet.id) {
				if (submittedSettings && !updateMatchesReadback(submittedSettings, updatedScaleSet)) {
					conflictingEvent = true;
					if (updateState === 'verified') {
						clearVerificationToast();
						showUpdateModal = false;
						showDeleteModal = false;
						showDeleteInstanceModal = false;
						selectedInstance = null;
						updateState = 'unknown';
						updateStatusMessage = `Update outcome unknown. ${conflictMessage}`;
					}
				}
				scaleSet = updatedScaleSet;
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
		clearVerificationToast();
		loadRequestSequence++;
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

	{#if updateStatusMessage && !showUpdateModal}
		<div
			class={updateState === 'unknown' ? 'mb-6 rounded-md bg-amber-50 dark:bg-amber-900 p-4' : 'mb-6 rounded-md bg-green-50 dark:bg-green-900 p-4'}
			role={updateState === 'unknown' ? 'alert' : 'status'}
			aria-live={updateState === 'unknown' ? 'assertive' : 'polite'}
		>
			<p class={updateState === 'unknown' ? 'text-sm font-medium text-amber-900 dark:text-amber-100' : 'text-sm font-medium text-green-900 dark:text-green-100'}>
				{updateStatusMessage}
			</p>
		</div>
	{/if}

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
			onEdit={() => {
				if (updateState === 'unknown') {
					toastStore.warning('Refresh Required', 'Refresh the page to reconcile the controller state before submitting another update.');
					return;
				}
				showUpdateModal = true;
			}}
			editDisabled={actionsBlocked}
			deleteDisabled={actionsBlocked}
			onDelete={() => showDeleteModal = true}
		/>

		<section class="rounded-lg bg-white p-4 text-sm text-gray-700 shadow dark:bg-gray-800 dark:text-gray-200" aria-labelledby="controller-heading">
			<h2 id="controller-heading" class="font-semibold text-gray-900 dark:text-white">Controller status</h2>
			<p class="mt-1" aria-live="polite">
				{#if updateState === 'unknown'}
					Settings may be stale. Refresh this page before relying on the runner limit.
				{:else if updateState === 'pending' || updateState === 'acknowledged'}
					Waiting for GARM to confirm the new settings.
				{:else if scaleSet.state === 'error'}
					GARM reported an error. Review the controller logs before retrying.
				{:else if scaleSet.state === 'pending_delete' || scaleSet.state === 'pending_force_delete'}
					Deletion is pending. Avoid routing new jobs to this Scale Set.
				{:else if scaleSet.state === 'pending_create'}
					Creation is pending. Wait for GARM to confirm creation before routing jobs.
				{:else if scaleSet.state !== 'created'}
					Creation status is unknown. Refresh this page to check again.
				{:else if !scaleSet.enabled}
					This Scale Set is disabled. Check whether it was intentionally paused.
				{:else if !scaleSet.max_runners || scaleSet.max_runners < 1}
					No positive runner limit reported. Check the maximum runner setting.
				{:else if (scaleSet.min_idle_runners ?? 0) > scaleSet.max_runners}
					The minimum idle count exceeds the runner limit. Check both settings.
				{:else}
					GARM reports this Scale Set is enabled with a limit of {scaleSet.max_runners} {scaleSet.max_runners === 1 ? 'runner' : 'runners'}.
				{/if}
			</p>
			<details class="mt-2">
				<summary class="cursor-pointer font-medium text-blue-700 dark:text-blue-300">What should I check before running a job?</summary>
				<ol class="mt-2 list-decimal space-y-1 pl-5">
					<li>Check the controller state ({scaleSet.state || 'unknown'}) and compare the limit with other Scale Sets sharing the provider. A configured limit does not guarantee free capacity.</li>
					<li>Confirm that the workflow targets this Scale Set and that its repository has access to the runner group in GitHub.</li>
					<li>Compare queued and running jobs in GitHub with the instances below. Check provider health and confirm that finished runners were removed.</li>
				</ol>
			</details>
		</section>

		<!-- Scale Set Details -->
		<div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
			<!-- Basic Information -->
			<div class="bg-white dark:bg-gray-800 shadow rounded-lg">
				<div class="px-4 py-5 sm:p-6">
					<h2 class="text-lg font-medium text-gray-900 dark:text-white mb-4">Basic Information</h2>
					<dl class="space-y-4">
						<div>
							<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Scale Set ID</dt>
							<dd class="mt-1 text-sm text-gray-900 dark:text-white">{scaleSet.id}</dd>
						</div>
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
									<a href={resolve('/templates/[id]', { id: String((scaleSet as any).template_id) })} class="text-sm text-blue-600 dark:text-blue-400 hover:text-blue-500 dark:hover:text-blue-300">
										{(scaleSet as any).template_name}
									</a>
								{:else if (scaleSet as any).template_id}
									<a href={resolve('/templates/[id]', { id: String((scaleSet as any).template_id) })} class="text-sm text-blue-600 dark:text-blue-400 hover:text-blue-500 dark:hover:text-blue-300">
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
								<dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Labels</dt>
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
		<fieldset disabled={actionsBlocked} class="min-w-0">
			<InstancesSection instances={scaleSet.instances || []} entityType="scaleset" onDeleteInstance={openDeleteInstanceModal} />
		</fieldset>

	{/if}
</div>

<!-- Modals -->
{#if showUpdateModal && scaleSet}
	<UpdateScaleSetModal
		pool={scaleSet}
		onSubmit={handleUpdate}
		submissionStatus={updateStatusMessage}
		on:close={() => showUpdateModal = false}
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
