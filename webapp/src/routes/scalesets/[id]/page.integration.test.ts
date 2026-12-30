import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { createMockScaleSet, createMockInstance } from '../../../test/factories.js';

// Mock $app/state (this page uses $app/state, not $app/stores)
vi.mock('$app/state', () => ({
	page: {
		params: { id: '123' },
		url: new URL('http://localhost/scalesets/123')
	}
}));

vi.mock('$app/navigation', () => ({
	goto: vi.fn()
}));

vi.mock('$lib/api/client.js', () => ({
	garmApi: {
		getScaleSet: vi.fn(),
		updateScaleSet: vi.fn(),
		listTemplates: vi.fn().mockResolvedValue([]),
		listProxies: vi.fn().mockResolvedValue([]),
		deleteScaleSet: vi.fn(),
		deleteInstance: vi.fn()
	}
}));

vi.mock('$lib/stores/websocket.js', () => ({
	websocketStore: {
		subscribeToEntity: vi.fn(() => vi.fn()),
		subscribe: vi.fn(() => () => {})
	}
}));

vi.mock('$lib/stores/eager-cache.js', () => ({
	eagerCache: {
		subscribe: vi.fn((callback: any) => {
			callback({
				pools: [],
				repositories: [],
				organizations: [],
				enterprises: [],
				scalesets: [],
				credentials: [],
				endpoints: [],
				controllerInfo: null,
				loaded: {},
				loading: {},
				errorMessages: {}
			});
			return () => {};
		})
	},
	eagerCacheManager: {
		getScaleSets: vi.fn(),
		retryResource: vi.fn()
	}
}));

vi.mock('$lib/stores/toast.js', () => ({
	toastStore: {
		remove: vi.fn(),
		success: vi.fn(),
		error: vi.fn(),
		info: vi.fn(),
		warning: vi.fn(),
		add: vi.fn()
	}
}));

vi.mock('$lib/utils/apiError', () => ({
	extractAPIError: vi.fn((err) => err.message || 'Unknown error')
}));

// Reset any component mocks that might be set by setup.ts
vi.unmock('$lib/components/UpdateScaleSetModal.svelte');
vi.unmock('$lib/components/DeleteModal.svelte');
vi.unmock('$lib/components/DetailHeader.svelte');
vi.unmock('$lib/components/InstancesSection.svelte');
vi.unmock('$lib/components/cells');

import ScaleSetDetailPage from './+page.svelte';

const mockScaleSet = createMockScaleSet({
	id: 123,
	name: 'test-scaleset',
	provider_name: 'test-provider',
	image: 'ubuntu:22.04',
	flavor: 'default',
	enabled: true,
	max_runners: 10,
	min_idle_runners: 1,
	os_type: 'linux',
	os_arch: 'amd64',
	runner_bootstrap_timeout: 20,
	runner_prefix: 'garm',
	repo_id: 'repo-123',
	repo_name: 'test-repo',
	scale_set_id: 8,
	state: 'active',
	desired_runner_count: 5,
	'github-runner-group': 'default',
	instances: [createMockInstance({ name: 'ss-inst-1', status: 'running' })],
	endpoint: {
		name: 'github.com',
		endpoint_type: 'github',
		description: 'GitHub endpoint',
		api_base_url: 'https://api.github.com',
		base_url: 'https://github.com',
		upload_base_url: 'https://uploads.github.com',
		created_at: '2024-01-01T00:00:00Z',
		updated_at: '2024-01-01T00:00:00Z'
	}
});

let garmApi: any;

describe('Scale Set Detail Page Integration Tests', () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		const apiModule = await import('$lib/api/client.js');
		garmApi = apiModule.garmApi;
		(garmApi.getScaleSet as any).mockResolvedValue(mockScaleSet);
	});

	it('should show loading state initially', async () => {
		(garmApi.getScaleSet as any).mockImplementation(
			() => new Promise((resolve) => setTimeout(() => resolve(mockScaleSet), 200))
		);

		render(ScaleSetDetailPage);

		expect(screen.getByText('Loading scale set...')).toBeInTheDocument();
	});

	it('should render scale set details after loading', async () => {
		render(ScaleSetDetailPage);

		await waitFor(() => {
			expect(screen.getByRole('heading', { name: 'test-scaleset' })).toBeInTheDocument();
		});

		await waitFor(() => {
			expect(screen.getAllByText('test-provider')[0]).toBeInTheDocument();
			expect(screen.getAllByText('ubuntu:22.04')[0]).toBeInTheDocument();
			expect(screen.getAllByText('default')[0]).toBeInTheDocument();
		});
	});

	it('should show breadcrumb navigation with Scale Sets link', async () => {
		render(ScaleSetDetailPage);

		const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
		expect(breadcrumb).toBeInTheDocument();

		const scalesetsLink = screen.getByRole('link', { name: /Scale Sets/i });
		expect(scalesetsLink).toBeInTheDocument();
		expect(scalesetsLink).toHaveAttribute('href', '/scalesets');

		await waitFor(() => {
			// test-scaleset appears in breadcrumb, heading, and Name field
			expect(screen.getAllByText('test-scaleset').length).toBeGreaterThanOrEqual(2);
		});
	});

	it('should display configuration details', async () => {
		render(ScaleSetDetailPage);

		await waitFor(() => {
			expect(screen.getByText('Configuration')).toBeInTheDocument();
			expect(screen.getByText('Max Runners')).toBeInTheDocument();
			expect(screen.getAllByText('10')[0]).toBeInTheDocument();
			expect(screen.getByText('Min Idle Runners')).toBeInTheDocument();
			expect(screen.getAllByText('1')[0]).toBeInTheDocument();
			expect(screen.getByText('Bootstrap Timeout')).toBeInTheDocument();
			expect(screen.getByText('20 minutes')).toBeInTheDocument();
			expect(screen.getByText('Runner Prefix')).toBeInTheDocument();
			expect(screen.getAllByText('garm')[0]).toBeInTheDocument();
			expect(screen.getByText('OS Type / Architecture')).toBeInTheDocument();
			expect(screen.getByText('linux / amd64')).toBeInTheDocument();
		});
	});

	it('should show Enabled badge when scale set is enabled', async () => {
		render(ScaleSetDetailPage);

		await waitFor(() => {
			expect(screen.getByText('Enabled')).toBeInTheDocument();
		});
	});

	it('should show Disabled badge when scale set is disabled', async () => {
		const disabledScaleSet = createMockScaleSet({
			...mockScaleSet,
			enabled: false
		});
		(garmApi.getScaleSet as any).mockResolvedValue(disabledScaleSet);

		render(ScaleSetDetailPage);

		await waitFor(() => {
			// The Status field shows 'Disabled' as badge text; shell access also shows 'Disabled'
			const disabledBadges = screen.getAllByText('Disabled');
			expect(disabledBadges.length).toBeGreaterThanOrEqual(1);
		});
	});

	it('should show GitHub Runner Group when present', async () => {
		render(ScaleSetDetailPage);

		await waitFor(() => {
			expect(screen.getByText('GitHub Runner Group')).toBeInTheDocument();
			// 'default' appears in multiple places (flavor, runner group), so use getAllByText
			expect(screen.getAllByText('default').length).toBeGreaterThanOrEqual(1);
		});
	});

	it('should handle error state when API fails', async () => {
		(garmApi.getScaleSet as any).mockRejectedValue(new Error('Failed to load scale set'));

		const { container } = render(ScaleSetDetailPage);

		await waitFor(() => {
			expect(screen.getByText('Failed to load scale set')).toBeInTheDocument();
		});

		// Error is displayed in a red container
		const errorElement = container.querySelector('.bg-red-50');
		expect(errorElement).toBeInTheDocument();

		// The detail header should not be rendered when there is an error
		expect(screen.queryByRole('heading', { name: 'test-scaleset' })).not.toBeInTheDocument();
	});

	it.each(['123bogus', '123.5', '0123', '9007199254740993'])('refuses invalid route %s before reading', async (id) => {
		const { page } = await import('$app/state');
		const previous = page.params;
		try {
			Object.assign(page, { params: { id } });
			render(ScaleSetDetailPage);
			await screen.findByText('Invalid scale set ID');
			expect(garmApi.getScaleSet).not.toHaveBeenCalled();
		} finally {
			Object.assign(page, { params: previous });
		}
	});

	it.each([undefined, 456, '123'])('rejects initial data with controller ID %s', async (id) => {
		(garmApi.getScaleSet as any).mockResolvedValueOnce({ ...mockScaleSet, id });
		render(ScaleSetDetailPage);
		await screen.findByText(/controller returned a different or missing scale set ID/i);
		expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
		expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
	});

	it.each([undefined, 456, '123'])('rejects matching settings with controller ID %s', async (id) => {
		(garmApi.getScaleSet as any)
			.mockResolvedValueOnce(mockScaleSet)
			.mockResolvedValueOnce({ ...mockScaleSet, id, name: 'updated-scaleset' });
		(garmApi.updateScaleSet as any).mockResolvedValue(undefined);
		render(ScaleSetDetailPage);
		fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
		fireEvent.input(await screen.findByLabelText('Scale Set Name'), { target: { value: 'updated-scaleset' } });
		fireEvent.click(screen.getByRole('button', { name: 'Update Scale Set' }));

		expect(await screen.findByRole('alert')).toHaveTextContent(/different or missing scale set ID/i);
		expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();
		expect(screen.getByRole('heading', { name: 'test-scaleset' })).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled();
		expect(garmApi.updateScaleSet).toHaveBeenCalledTimes(1);
		const { toastStore } = await import('$lib/stores/toast.js');
		expect(toastStore.success).not.toHaveBeenCalled();
	});

	it('reports the Scale Set update as verified only after matching controller readback', async () => {
		const updatedScaleSet = createMockScaleSet({ ...mockScaleSet, name: 'updated-scaleset' });
		(garmApi.getScaleSet as any)
			.mockResolvedValueOnce(mockScaleSet)
			.mockResolvedValueOnce(updatedScaleSet);
		(garmApi.updateScaleSet as any).mockResolvedValue(undefined);

		render(ScaleSetDetailPage);
		await screen.findByRole('heading', { name: 'test-scaleset' });
		fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
		const nameInput = await screen.findByLabelText('Scale Set Name');
		fireEvent.input(nameInput, { target: { value: 'updated-scaleset' } });
		fireEvent.click(screen.getByRole('button', { name: 'Update Scale Set' }));

		await waitFor(() => expect(garmApi.updateScaleSet).toHaveBeenCalled());
		expect(garmApi.updateScaleSet.mock.calls[0][1]).toEqual({ name: 'updated-scaleset', enable_shell: false });
		await screen.findByText(/GARM controller readback verified for updated-scaleset/i);
		expect(screen.getByRole('heading', { name: 'updated-scaleset' })).toBeInTheDocument();
		expect(garmApi.updateScaleSet).toHaveBeenCalledWith(123, { name: 'updated-scaleset', enable_shell: false });
		expect(garmApi.getScaleSet).toHaveBeenCalledTimes(2);
		const { toastStore } = await import('$lib/stores/toast.js');
		expect(toastStore.success).toHaveBeenCalledWith(
			'Scale Set Update Verified',
			expect.stringContaining('controller readback matches')
		);
	});

	it('shows an unknown outcome and blocks another update when controller readback fails', async () => {
		(garmApi.getScaleSet as any)
			.mockResolvedValueOnce(mockScaleSet)
			.mockRejectedValueOnce(new Error('Readback unavailable'));
		(garmApi.updateScaleSet as any).mockResolvedValue(undefined);

		render(ScaleSetDetailPage);
		await screen.findByRole('heading', { name: 'test-scaleset' });
		fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
		const nameInput = await screen.findByLabelText('Scale Set Name');
		fireEvent.input(nameInput, { target: { value: 'updated-scaleset' } });
		fireEvent.click(screen.getByRole('button', { name: 'Update Scale Set' }));

		const unknownStatus = await screen.findByRole('alert');
		expect(unknownStatus).toHaveTextContent('Update outcome unknown');
		expect(unknownStatus).toHaveTextContent('displayed settings may be stale');
		expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled();
		expect(garmApi.updateScaleSet).toHaveBeenCalledTimes(1);
		const { toastStore } = await import('$lib/stores/toast.js');
		expect(toastStore.warning).toHaveBeenCalledWith('Update Outcome Unknown', expect.any(String));
		expect(toastStore.success).not.toHaveBeenCalled();
	});

	it('does not call an update verified when a fresh controller readback is stale', async () => {
		(garmApi.getScaleSet as any)
			.mockResolvedValueOnce(mockScaleSet)
			.mockResolvedValueOnce(mockScaleSet);
		(garmApi.updateScaleSet as any).mockResolvedValue(undefined);

		render(ScaleSetDetailPage);
		await screen.findByRole('heading', { name: 'test-scaleset' });
		fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
		const nameInput = await screen.findByLabelText('Scale Set Name');
		fireEvent.input(nameInput, { target: { value: 'updated-scaleset' } });
		fireEvent.click(screen.getByRole('button', { name: 'Update Scale Set' }));

		const unknownStatus = await screen.findByRole('alert');
		expect(unknownStatus).toHaveTextContent('controller readback does not yet match');
		expect(unknownStatus).toHaveTextContent('Update outcome unknown');
		const { toastStore } = await import('$lib/stores/toast.js');
		expect(toastStore.success).not.toHaveBeenCalled();
	});

	it.each(['during readback', 'after verification'])('holds conflicting scale set events %s', async (timing) => {
		const { toastStore } = await import('$lib/stores/toast.js');
		vi.mocked(toastStore.success).mockReturnValueOnce('verified-toast');
		const { websocketStore } = await import('$lib/stores/websocket.js');
		const updated = { ...mockScaleSet, name: 'updated-scaleset' };
		let finish!: (value: typeof updated) => void;
		garmApi.getScaleSet.mockResolvedValueOnce(mockScaleSet)
			.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
		garmApi.updateScaleSet.mockResolvedValue(undefined);
		render(ScaleSetDetailPage);
		fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
		fireEvent.input(await screen.findByLabelText('Scale Set Name'), { target: { value: updated.name } });
		fireEvent.click(screen.getByRole('button', { name: 'Update Scale Set' }));
		await screen.findByText(/GARM accepted the update/i);

		const subscription = vi.mocked(websocketStore.subscribeToEntity).mock.calls
			.find(([entity]) => entity === 'scaleset')!;
		const emit = (payload: typeof mockScaleSet) =>
			subscription[2]({ 'entity-type': 'scaleset', operation: 'update', payload });
		if (timing === 'after verification') {
			finish(updated);
			await screen.findByText(/controller readback verified/i);
			emit({ ...mockScaleSet, id: 456 });
			emit(updated);
			emit(updated);
			await screen.findByText(/controller readback verified/i);
		}
		emit(mockScaleSet);
		if (timing === 'during readback') finish(updated);
		expect(await screen.findByRole('alert')).toHaveTextContent(/conflicting scale set event/i);
		if (timing === 'after verification') expect(toastStore.remove).toHaveBeenCalledWith('verified-toast');
		else expect(toastStore.success).not.toHaveBeenCalled();
		expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();
		emit(updated);
		await waitFor(() => expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled());
		expect(screen.queryByText(/controller readback verified/i)).toBeNull();
		expect(garmApi.updateScaleSet).toHaveBeenCalledTimes(1);
	});

	it('keeps the Scale Set submit pending through readback and prevents a duplicate request', async () => {
		const updatedScaleSet = createMockScaleSet({ ...mockScaleSet, name: 'updated-scaleset' });
		let resolveReadback: ((scaleSet: typeof mockScaleSet) => void) | undefined;
		(garmApi.getScaleSet as any)
			.mockResolvedValueOnce(mockScaleSet)
			.mockImplementationOnce(() => new Promise((resolve) => { resolveReadback = resolve; }));
		(garmApi.updateScaleSet as any).mockResolvedValue(undefined);

		render(ScaleSetDetailPage);
		await screen.findByRole('heading', { name: 'test-scaleset' });
		fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
		const nameInput = await screen.findByLabelText('Scale Set Name');
		fireEvent.input(nameInput, { target: { value: 'updated-scaleset' } });
		fireEvent.click(screen.getByRole('button', { name: 'Update Scale Set' }));

		await screen.findByText(/GARM accepted the update\. Checking the controller readback/i);
		const submitButton = screen.getByRole('button', { name: /Updating/i });
		expect(submitButton).toBeDisabled();
		fireEvent.click(submitButton);
		expect(garmApi.updateScaleSet).toHaveBeenCalledTimes(1);

		expect(resolveReadback).toBeDefined();
		resolveReadback!(updatedScaleSet);
		await screen.findByText(/GARM controller readback verified for updated-scaleset/i);
	});
});
