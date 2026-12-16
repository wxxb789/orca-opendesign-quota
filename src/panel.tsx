import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Heading,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  update,
  type PanelContext
} from 'orca'
import {
  ERROR_THRESHOLD_PERCENT,
  WARNING_THRESHOLD_PERCENT,
  formatCredits,
  formatPercent,
  formatUsd,
  formatWindowName,
  type QuotaTone,
  type QuotaState,
  type QuotaWindow
} from './quota'

const initialState: QuotaState = {
  snapshot: null,
  error: null,
  updatedAt: null,
  lastAttemptAt: null,
  refreshing: true
}

const quotaState = atom<QuotaState>('quotaState', initialState)

function displayTone(snapshotTone: QuotaTone): 'success' | 'warning' | 'danger' {
  if (snapshotTone === 'error') return 'danger'
  if (snapshotTone === 'warning') return 'warning'
  return 'success'
}

function windowTone(percent: number): 'neutral' | 'warning' | 'danger' {
  if (percent <= ERROR_THRESHOLD_PERCENT) return 'danger'
  if (percent <= WARNING_THRESHOLD_PERCENT) return 'warning'
  return 'neutral'
}

function windowStatus(percent: number): string {
  if (percent <= ERROR_THRESHOLD_PERCENT) return 'Critical'
  if (percent <= WARNING_THRESHOLD_PERCENT) return 'Low'
  return 'Healthy'
}

function requestFailure(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message
  return 'Could not reach the plugin worker.'
}

function refreshNow(): void {
  update(quotaState, (current) => ({ ...current, refreshing: true }))
  void plugin
    .request('quota.refresh', undefined)
    .then((next) => set(quotaState, next))
    .catch((error: unknown) => {
      update(quotaState, (current) => ({
        ...current,
        refreshing: false,
        error: { code: 'request_failed', message: requestFailure(error) }
      }))
    })
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('quota.changed', (next) => set(quotaState, next)))
  void plugin
    .request('quota.get', undefined, { signal: ctx.signal })
    .then((next) => {
      if (!ctx.signal.aborted) set(quotaState, next)
    })
    .catch((error: unknown) => {
      if (ctx.signal.aborted) return
      update(quotaState, (current) => ({
        ...current,
        refreshing: false,
        error: { code: 'request_failed', message: requestFailure(error) }
      }))
    })
}

function WindowCard({ quotaWindow }: { quotaWindow: QuotaWindow }) {
  const tone = windowTone(quotaWindow.remainingPercent)
  const status = windowStatus(quotaWindow.remainingPercent)
  return (
    <Card title={formatWindowName(quotaWindow.key)}>
      <Stack gap="xs">
        <Row justify="between" align="center">
          <Text weight="semibold">
            {`${formatPercent(quotaWindow.usedPercent)} used · ${formatPercent(quotaWindow.remainingPercent)} remaining`}
          </Text>
          <Badge tone={tone}>{status}</Badge>
        </Row>
        <Progress label={`${formatWindowName(quotaWindow.key)} quota used`} value={quotaWindow.usedPercent} />
        <Row justify="between" wrap gap="xs">
          <Text muted size="sm">
            {`${formatCredits(quotaWindow.usedCredits)} / ${formatCredits(quotaWindow.limitCredits)} credits used`}
          </Text>
          {quotaWindow.resetsAt !== null ? (
            <Text muted size="sm">
              Resets <RelativeTime at={quotaWindow.resetsAt} format="long" />
            </Text>
          ) : (
            <Text muted size="sm">Reset time unknown</Text>
          )}
        </Row>
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const state = read(quotaState)
  const snapshot = state.snapshot
  const updatedAt = state.updatedAt ?? snapshot?.fetchedAt ?? null
  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="sm">
        <Heading level={2}>OpenDesign Quota</Heading>
        <Button
          icon="refresh"
          size="sm"
          variant="solid"
          tooltip="Refresh OpenDesign quota now"
          disabled={state.refreshing}
          onPress={refreshNow}
        >
          {state.refreshing ? 'Refreshing…' : 'Refresh'}
        </Button>
      </Row>

      {state.error ? (
        <Callout
          tone={snapshot ? 'warning' : 'danger'}
          title={snapshot ? 'Refresh failed — showing cached values' : 'Unable to load OpenDesign quota'}
          icon="warning"
        >
          <Stack gap="xs">
            <Text>{state.error.message}</Text>
            <Text muted size="xs">Check the plugin's configPath and apiBaseUrl settings, then press Refresh.</Text>
          </Stack>
        </Callout>
      ) : null}

      {!snapshot && !state.error && state.refreshing ? (
        <Row gap="sm" align="center">
          <Spinner label="Loading OpenDesign quota" />
          <Text muted>Loading quota…</Text>
        </Row>
      ) : null}

      {!snapshot && state.error ? <Text muted size="sm">No cached quota is available yet.</Text> : null}

      {snapshot ? (
        <>
          <Row gap="xs" align="center" wrap>
            {snapshot.planTier ? <Badge tone="accent">{`${snapshot.planTier} plan`}</Badge> : null}
            <Badge tone={displayTone(snapshot.tone)}>
              {snapshot.sevenDay
                ? `${formatPercent(snapshot.sevenDay.usedPercent)} weekly used`
                : snapshot.minRemainingPercent === null
                  ? 'Quota windows unavailable'
                  : `${formatPercent(snapshot.minRemainingPercent)} minimum remaining`}
            </Badge>
            {snapshot.funding ? <Badge tone="neutral">{snapshot.funding}</Badge> : null}
          </Row>

          {snapshot.sevenDay ? <WindowCard quotaWindow={snapshot.sevenDay} /> : null}
          {snapshot.fiveHour ? <WindowCard quotaWindow={snapshot.fiveHour} /> : null}
          {!snapshot.fiveHour && !snapshot.sevenDay ? (
            <Text muted size="sm">No quota windows reported for this workspace.</Text>
          ) : null}

          <Separator />

          <Card title="Wallet">
            <Stack gap="xs">
              <Row justify="between" align="center">
                <Text weight="semibold">{formatUsd(snapshot.wallet.balanceUsd)}</Text>
                <Text muted size="sm">balance</Text>
              </Row>
              {snapshot.wallet.expiresAt !== null ? (
                <Text muted size="sm">
                  Expires <RelativeTime at={snapshot.wallet.expiresAt} format="long" />
                </Text>
              ) : (
                <Text muted size="sm">No wallet expiry reported</Text>
              )}
            </Stack>
          </Card>

          <Row justify="between" align="center">
            {updatedAt !== null ? (
              <Text muted size="xs">
                Updated <RelativeTime at={updatedAt} format="long" />
              </Text>
            ) : (
              <Text muted size="xs">Not updated yet</Text>
            )}
          </Row>
        </>
      ) : null}
    </Stack>
  )
}
