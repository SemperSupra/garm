<script lang="ts">
	import { createEventDispatcher } from 'svelte';
	import type { ScaleSet } from '$lib/api/generated/api.js';
	import UpdatePoolModal from './UpdatePoolModal.svelte';

	const dispatch = createEventDispatcher<{
		close: void;
		readController: void;
		submit: any;
	}>();

	export let pool: ScaleSet;
	export let submitting = false;
	export let blockedReason = '';
	export let canReadController = false;
</script>

<UpdatePoolModal
	{pool}
	{submitting}
	{blockedReason}
	{canReadController}
	on:readController={() => dispatch('readController')}
	poolType="scaleset"
	on:close={() => dispatch('close')}
	on:submit={(e) => dispatch('submit', e.detail)}
/>
