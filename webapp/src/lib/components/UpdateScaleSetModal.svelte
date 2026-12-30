<script lang="ts">
	import { createEventDispatcher } from 'svelte';
	import type { ScaleSet, UpdateScaleSetParams } from '$lib/api/generated/api.js';
	import UpdatePoolModal from './UpdatePoolModal.svelte';

	const dispatch = createEventDispatcher<{
		close: void;
		submit: any;
	}>();

	export let pool: ScaleSet;
	export let onSubmit: ((params: UpdateScaleSetParams) => Promise<void>) | undefined = undefined;
	export let submissionStatus = '';
</script>

<UpdatePoolModal
	{pool}
	poolType="scaleset"
	{onSubmit}
	{submissionStatus}
	on:close={() => dispatch('close')}
	on:submit={(e) => dispatch('submit', e.detail)}
/>
