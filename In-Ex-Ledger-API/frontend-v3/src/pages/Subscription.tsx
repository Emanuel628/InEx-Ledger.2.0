import { useEffect, useState } from 'react'
import { AlertTriangle, CalendarDays, CheckCircle2, CreditCard, Download, ExternalLink, ReceiptText, X } from 'lucide-react'
import type { PageProps } from '../App'
import AppShell from '../components/AppShell'
import { usePlan } from '../context/PlanContext'
import {
  cancelSubscription,
  formatBillingDateFromUnix,
  formatBillingInvoiceAmount,
  formatSubscriptionDate,
  loadBillingOverview,
  loadBillingPricing,
  openBillingPortal,
  resumeSubscription,
  startCheckout,
  type BillingInterval,
  type BillingInvoice,
  type BillingOverview,
  type BillingPaymentMethod,
  type BillingPricing,
  type BillingSubscription,
} from '../lib/billingApi'
import { downloadCsv } from '../lib/browserDownload'
import { BASIC_LIMITS_NOTE, formatPlanPeriod, formatPlanPrice } from '../lib/planContent'

function Subscription(props: PageProps) {
  const { isPro, refreshPlanContext } = usePlan()
  const [interval, setBillingInterval] = useState<BillingInterval>(readPreferredBillingInterval)
  const [overview, setOverview] = useState<BillingOverview | null>(null)
  const [pricing, setPricing] = useState<BillingPricing | null>(null)
  const [loadingData, setLoadingData] = useState(true)
  const [dataError, setDataError] = useState('')
  const [working, setWorking] = useState(false)
  const [confirmingCheckout, setConfirmingCheckout] = useState(false)
  const [showCancelModal, setShowCancelModal] = useState(false)

  async function refreshSubscription() {
    setLoadingData(true)
    setDataError('')
    try {
      const [nextOverview, nextPricing] = await Promise.all([
        loadBillingOverview(),
        loadBillingPricing(),
      ])
      setOverview(nextOverview)
      setPricing(nextPricing)
    } catch (error) {
      setDataError(error instanceof Error ? error.message : 'Unable to load subscription.')
      setOverview(null)
    } finally {
      setLoadingData(false)
    }
  }

  useEffect(() => {
    void refreshSubscription()
  }, [])

  // Stripe's webhook can land a beat after the success redirect, so a plain
  // reload right after checkout can still show stale plan state. Poll briefly
  // instead of trusting the first read.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const checkoutState = params.get('checkout')
    if (!checkoutState) return

    const cleanUrl = new URL(window.location.href)
    cleanUrl.searchParams.delete('checkout')
    window.history.replaceState({}, '', `${cleanUrl.pathname}${cleanUrl.search}${cleanUrl.hash}`)

    if (checkoutState === 'cancel') {
      setDataError('Checkout was canceled. No changes were made to your plan.')
      return
    }
    if (checkoutState !== 'success') return

    let cancelled = false
    setConfirmingCheckout(true)
    ;(async () => {
      const maxAttempts = 6
      for (let attempt = 0; attempt < maxAttempts && !cancelled; attempt += 1) {
        try {
          const nextOverview = await loadBillingOverview()
          if (cancelled) return
          setOverview(nextOverview)
          await refreshPlanContext()
          if (nextOverview?.subscription?.isPaid || nextOverview?.subscription?.isTrialing) {
            break
          }
        } catch {
          // A transient failure here should not stop checkout confirmation.
        }
        if (cancelled) return
        if (attempt < maxAttempts - 1) {
          await new Promise((resolve) => window.setTimeout(resolve, 1500))
        }
      }
      if (!cancelled) setConfirmingCheckout(false)
    })()

    return () => {
      cancelled = true
    }
  }, [refreshPlanContext])

  const subscription = overview?.subscription
  const isProActive = Boolean(isPro && (subscription?.isPaid || subscription?.isTrialing))
  const canResume = Boolean(subscription?.cancelAtPeriodEnd || subscription?.isCanceledWithRemainingAccess || subscription?.isTrialDowngradedToFree)
  const shouldManageExistingSubscription = Boolean((subscription?.isPaid || subscription?.stripeSubscriptionId) && !canResume)
  const needsBillingPortal = ['past_due', 'unpaid'].includes(String(subscription?.effectiveStatus || subscription?.status || '').toLowerCase())
  const canSwitchIntervalDirectly = Boolean(
    isProActive && shouldManageExistingSubscription && subscription?.billingInterval && interval !== subscription.billingInterval
  )
  const invoices = overview?.invoices || []
  const paymentMethod = overview?.paymentMethod
  const currentPlanName = isProActive ? 'Pro' : 'Basic'
  const planStatus = formatPlanStatus(subscription, isProActive)
  const periodSummary = formatPeriodSummary(subscription, isProActive)
  const billingIntervalLabel = formatBillingInterval(subscription?.billingInterval || interval)
  const primaryAction = resolvePrimaryBillingAction({
    canResume,
    canSwitchIntervalDirectly,
    isProActive,
    needsBillingPortal,
    shouldManageExistingSubscription,
    subscription,
    interval,
  })

  async function handleCheckout() {
    setWorking(true)
    setDataError('')
    try {
      if (canResume) {
        await handleResume()
        return
      }
      if (canSwitchIntervalDirectly) {
        await handleSwitchInterval()
        return
      }
      if (shouldManageExistingSubscription || needsBillingPortal) {
        await openBillingPortal()
        return
      }
      await startCheckout(interval)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to start checkout.'
      if (/existing subscription|already have an active subscription|conflict/i.test(message)) {
        try {
          await openBillingPortal()
          return
        } catch (portalError) {
          setDataError(portalError instanceof Error ? portalError.message : message)
        }
      } else {
        setDataError(message)
      }
      setWorking(false)
    }
  }

  function chooseBillingInterval(nextInterval: BillingInterval) {
    setBillingInterval(nextInterval)
    window.sessionStorage.setItem('inex-preferred-billing-interval', nextInterval)
  }

  async function handleResume() {
    setWorking(true)
    setDataError('')
    try {
      const updated = await resumeSubscription(interval)
      setOverview((current) => current ? { ...current, subscription: updated } : current)
      await refreshPlanContext()
    } catch (error) {
      setDataError(error instanceof Error ? error.message : 'Unable to keep Pro active.')
    } finally {
      setWorking(false)
    }
  }

  async function handleSwitchInterval() {
    setWorking(true)
    setDataError('')
    try {
      const updated = await resumeSubscription(interval)
      setOverview((current) => current ? { ...current, subscription: updated } : current)
      await refreshPlanContext()
    } catch (error) {
      setDataError(error instanceof Error ? error.message : 'Unable to switch billing interval.')
    } finally {
      setWorking(false)
    }
  }

  async function handleOpenPortal() {
    setWorking(true)
    setDataError('')
    try {
      await openBillingPortal()
    } catch (error) {
      setDataError(error instanceof Error ? error.message : 'Unable to open Stripe portal.')
      setWorking(false)
    }
  }

  async function confirmCancel() {
    setShowCancelModal(false)
    setWorking(true)
    setDataError('')
    try {
      const updated = await cancelSubscription()
      setOverview((current) => current ? { ...current, subscription: updated } : current)
      await refreshPlanContext()
    } catch (error) {
      setDataError(error instanceof Error ? error.message : 'Unable to cancel subscription.')
    } finally {
      setWorking(false)
    }
  }

  function downloadInvoicesCsv() {
    const rows = [
      ['Invoice', 'Date', 'Status', 'Total', 'Currency'],
      ...invoices.map((invoice) => [
        invoice.number || invoice.id,
        formatBillingDateFromUnix(invoice.created),
        invoice.status || 'paid',
        String((Number(invoice.amount_paid ?? invoice.amount_due ?? 0) / 100).toFixed(2)),
        (invoice.currency || 'usd').toUpperCase(),
      ]),
    ]
    downloadCsv(rows, 'inex-ledger-subscription-invoices.csv')
  }

  return (
    <AppShell {...props}>
      <main className="transactions-page subscription-page-v3">
        <section className="page-heading">
          <div>
            <p className="eyebrow">Billing</p>
            <h1>Plan and billing</h1>
            <p>{loadingData ? 'Loading billing details.' : isProActive ? 'Review renewal, payment method, and subscription invoices.' : 'Manage your plan from one place.'}</p>
          </div>
        </section>

        {confirmingCheckout ? (
          <section className="top-alert checkout-confirm-banner" role="status">
            <CheckCircle2 size={18} />
            <div>
              <strong>Confirming your payment...</strong>
              <span>This usually only takes a few seconds.</span>
            </div>
          </section>
        ) : null}

        {dataError ? (
          <section className="top-alert" role="alert">
            <AlertTriangle size={18} />
            <div>
              <strong>{dataError}</strong>
              <span>Review the current plan state and try again.</span>
            </div>
            <button className="top-alert-close" type="button" aria-label="Dismiss subscription warning" onClick={() => setDataError('')}>
              <X size={16} />
            </button>
          </section>
        ) : null}

        {loadingData ? (
          <section className="subscription-upgrade-panel" aria-busy="true">
            <div className="subscription-upgrade-copy">
              <p className="eyebrow">Plan</p>
              <h2>Loading plan</h2>
              <p>Checking the current subscription state for this workspace.</p>
            </div>
          </section>
        ) : !isProActive ? (
          <section className="subscription-upgrade-panel" aria-busy={loadingData}>
            <div className="subscription-upgrade-copy">
              <p className="eyebrow">Plan</p>
              <h2>You're on Basic</h2>
              <p>50 transactions and 25 receipt uploads a month. Pro removes those limits and adds automation and tax-ready exports.</p>
            </div>

            <div className="subscription-upgrade-controls">
              <div className="subscription-interval-toggle" role="group" aria-label="Billing interval">
                <button className={interval === 'monthly' ? 'is-selected' : ''} type="button" onClick={() => chooseBillingInterval('monthly')}>
                  Monthly
                  <strong>{formatPlanPrice(pricing, 'monthly')}<span>{formatPlanPeriod('monthly')}</span></strong>
                </button>
                <button className={interval === 'yearly' ? 'is-selected' : ''} type="button" onClick={() => chooseBillingInterval('yearly')}>
                  Yearly
                  <strong>{formatPlanPrice(pricing, 'yearly')}<span>{formatPlanPeriod('yearly')}</span></strong>
                </button>
              </div>

              <button className="primary-button" type="button" disabled={working || loadingData} onClick={() => void handleCheckout()}>
                <CreditCard size={18} />
                {working ? 'Opening checkout' : 'Upgrade to Pro'}
              </button>
            </div>
          </section>
        ) : (
          <>
            <section className="billing-focus-grid" aria-busy={loadingData}>
          <article className="billing-hero-card">
            <div className="billing-card-icon" aria-hidden="true">
              <CreditCard size={24} />
            </div>
            <div>
              <p className="eyebrow">Current plan</p>
              <h2>{loadingData ? 'Loading plan' : currentPlanName}</h2>
              <p>{loadingData ? 'Checking your subscription state.' : planStatus}</p>
            </div>
            <div className="billing-hero-actions">
              {!loadingData ? (
                <span className={`status-pill ${isProActive ? 'status-income' : 'status-draft'}`}>
                  {currentPlanName}
                </span>
              ) : null}
              {primaryAction ? (
                <button
                  className="primary-button"
                  type="button"
                  disabled={working || loadingData || (primaryAction.requiresPortal && !overview?.portalAvailable)}
                  onClick={() => void handleCheckout()}
                >
                  <CreditCard size={18} />
                  {working ? primaryAction.workingLabel : primaryAction.label}
                </button>
              ) : null}
            </div>
          </article>

          <article className="billing-side-card">
            <div className="billing-card-icon" aria-hidden="true">
              <CalendarDays size={22} />
            </div>
            <span className="status-pill status-cleared">{billingIntervalLabel}</span>
            <strong>{loadingData ? 'Loading billing period' : periodSummary.title}</strong>
            <p>{loadingData ? 'Billing details will appear shortly.' : periodSummary.description}</p>
          </article>
        </section>

        <section className="billing-action-grid">
          <article className="billing-action-card">
            <div className="billing-card-icon" aria-hidden="true">
              <CreditCard size={20} />
            </div>
            <div>
              <strong>{formatPaymentMethod(paymentMethod)}</strong>
              <p>{paymentMethod ? 'Default payment method for subscription billing.' : isProActive ? 'Add a payment method before the trial ends.' : 'Upgrade to Pro when you are ready to add one.'}</p>
            </div>
            {overview?.portalAvailable ? (
              <button className="secondary-button" type="button" onClick={() => void handleOpenPortal()} disabled={working || loadingData || !overview?.portalAvailable}>
                <ExternalLink size={16} />
                Manage payment
              </button>
            ) : null}
          </article>

          <article className="billing-action-card">
            <div className="billing-card-icon" aria-hidden="true">
              <ReceiptText size={20} />
            </div>
            <div>
              <strong>{invoices.length ? `${invoices.length} recent invoice${invoices.length === 1 ? '' : 's'}` : 'Invoice history'}</strong>
              <p>{invoices.length ? 'Recent Stripe receipts are available below.' : 'Subscription invoices appear after checkout.'}</p>
            </div>
            <button className="secondary-button" type="button" disabled={!invoices.length} onClick={() => document.getElementById('subscriptionInvoices')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>
              View invoices
            </button>
          </article>
        </section>

        <section className="subscription-plan-panel">
          <div className="table-panel-header">
            <div>
              <h2>{isProActive ? 'Billing interval' : 'Upgrade to Pro'}</h2>
              <p>{isProActive ? 'Choose the interval to apply at renewal when direct switching is available.' : 'Choose an interval before starting secure checkout.'}</p>
            </div>
          </div>
          <div className="subscription-plan-panel-body">
            {!isProActive ? (
              <div className="subscription-basic-note">
                <strong>Basic is active</strong>
                <p>{BASIC_LIMITS_NOTE}</p>
              </div>
            ) : null}

            <div className="subscription-interval-toggle" role="group" aria-label="Billing interval">
              <button className={interval === 'monthly' ? 'is-selected' : ''} type="button" onClick={() => chooseBillingInterval('monthly')}>
                Monthly
                <strong>{formatPlanPrice(pricing, 'monthly')}<span>{formatPlanPeriod('monthly')}</span></strong>
              </button>
              <button className={interval === 'yearly' ? 'is-selected' : ''} type="button" onClick={() => chooseBillingInterval('yearly')}>
                Yearly
                <strong>{formatPlanPrice(pricing, 'yearly')}<span>{formatPlanPeriod('yearly')}</span></strong>
              </button>
            </div>

            {(canResume || canSwitchIntervalDirectly) && subscription?.billingInterval && interval !== subscription.billingInterval ? (
              <p className="subscription-interval-note">
                Switching to {interval === 'monthly' ? 'monthly' : 'yearly'} billing applies at your next renewal. The current period is not prorated.
              </p>
            ) : null}

            <div className="filter-actions">
              {!isProActive ? (
                <button className="primary-button" type="button" disabled={working || loadingData} onClick={() => void handleCheckout()}>
                  <CreditCard size={18} />
                  {working ? 'Opening checkout' : 'Upgrade to Pro'}
                </button>
              ) : canResume ? (
                <button className="primary-button" type="button" disabled={working || loadingData} onClick={() => void handleResume()}>
                  <CreditCard size={18} />
                  {working ? 'Working' : 'Keep Pro active'}
                </button>
              ) : canSwitchIntervalDirectly ? (
                <button className="primary-button" type="button" disabled={working || loadingData} onClick={() => void handleSwitchInterval()}>
                  <CreditCard size={18} />
                  {working ? 'Switching' : `Switch to ${interval === 'monthly' ? 'monthly' : 'yearly'}`}
                </button>
              ) : null}
            </div>
          </div>
        </section>

        {!canResume ? (
          <section className="subscription-danger-panel">
            <div className="danger-icon" aria-hidden="true">
              <AlertTriangle size={18} />
            </div>
            <div>
              <strong>Cancel Pro</strong>
              <p>Keep access through the paid period, then return this workspace to Basic.</p>
            </div>
            <button className="secondary-button danger-button" type="button" disabled={working || loadingData} onClick={() => setShowCancelModal(true)}>
              Cancel subscription
            </button>
          </section>
        ) : null}

            <section className="table-panel" id="subscriptionInvoices">
            <div className="table-panel-header">
              <div>
                <h2>Invoice history</h2>
                <p>Recent subscription invoices and receipts.</p>
              </div>
              <button className="secondary-button" type="button" disabled={!invoices.length} onClick={downloadInvoicesCsv}>
                <Download size={17} />
                Export CSV
              </button>
            </div>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Invoice</th>
                    <th>Date</th>
                    <th>Payment method</th>
                    <th>Status</th>
                    <th className="align-right">Total</th>
                    <th className="action-col">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {invoices.length ? (
                    invoices.map((invoice) => (
                      <BillingInvoiceRow invoice={invoice} method={formatPaymentMethod(paymentMethod)} key={invoice.id} />
                    ))
                  ) : (
                    <tr>
                      <td colSpan={6}>
                        <div className="empty-table-state">
                          <strong>{loadingData ? 'Loading subscription invoices' : 'No subscription invoices yet'}</strong>
                          <span>Stripe receipts will appear after the first successful checkout.</span>
                        </div>
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
          </>
        )}
      </main>

      {showCancelModal ? (
        <div className="transaction-modal-backdrop" role="presentation" onMouseDown={() => setShowCancelModal(false)}>
          <section
            className="transaction-detail-modal subscription-action-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="cancelSubscriptionTitle"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="drawer-header">
              <div>
                <h2 id="cancelSubscriptionTitle">Cancel your subscription and return to Basic?</h2>
              </div>
              <button className="icon-button" type="button" aria-label="Close cancel subscription" onClick={() => setShowCancelModal(false)}>
                <X size={18} />
              </button>
            </div>
            <div className="transaction-detail-body">
              <p>
                You will keep full Pro access through the rest of your current billing period. After that, this workspace switches to Basic automatically.
                No refund is issued for the current period, and you can resubscribe any time.
              </p>
            </div>
            <div className="drawer-actions">
              <button className="secondary-button" type="button" onClick={() => setShowCancelModal(false)}>Never mind</button>
              <button className="secondary-button danger-button" type="button" onClick={() => void confirmCancel()}>Cancel and return to Basic</button>
            </div>
          </section>
        </div>
      ) : null}
    </AppShell>
  )
}

type PrimaryBillingActionOptions = {
  canResume: boolean
  canSwitchIntervalDirectly: boolean
  isProActive: boolean
  needsBillingPortal: boolean
  shouldManageExistingSubscription: boolean
  subscription?: BillingSubscription | null
  interval: BillingInterval
}

function resolvePrimaryBillingAction(options: PrimaryBillingActionOptions) {
  if (options.canResume) {
    return { label: 'Keep Pro active', workingLabel: 'Working', requiresPortal: false }
  }
  if (options.canSwitchIntervalDirectly) {
    return {
      label: `Switch to ${options.interval === 'monthly' ? 'monthly' : 'yearly'}`,
      workingLabel: 'Switching',
      requiresPortal: false,
    }
  }
  if (options.shouldManageExistingSubscription || options.needsBillingPortal) {
    return { label: 'Manage billing', workingLabel: 'Opening billing', requiresPortal: true }
  }
  if (options.isProActive && !options.subscription?.stripeSubscriptionId) {
    return { label: 'Add payment method', workingLabel: 'Opening checkout', requiresPortal: false }
  }
  if (!options.isProActive) {
    return { label: 'Upgrade to Pro', workingLabel: 'Opening checkout', requiresPortal: false }
  }
  return null
}

function formatPlanStatus(subscription: BillingSubscription | null | undefined, isProActive: boolean) {
  if (!isProActive) {
    return BASIC_LIMITS_NOTE
  }
  if (subscription?.isTrialing) {
    const trialEnd = formatSubscriptionDate(subscription.trialEndsAt || subscription.currentPeriodEnd)
    return trialEnd ? `Pro trial is active until ${trialEnd}.` : 'Pro trial is active.'
  }
  if (subscription?.cancelAtPeriodEnd || subscription?.isCanceledWithRemainingAccess) {
    const endDate = formatSubscriptionDate(subscription.currentPeriodEnd)
    return endDate ? `Pro remains active until ${endDate}, then switches to Basic.` : 'Pro remains active until the current period ends.'
  }
  if (subscription?.isPaid) {
    const renewalDate = formatSubscriptionDate(subscription.currentPeriodEnd)
    return renewalDate ? `Pro renews on ${renewalDate}.` : 'Pro subscription is active.'
  }
  return 'Pro access is active for this workspace.'
}

function formatPeriodSummary(subscription: BillingSubscription | null | undefined, isProActive: boolean) {
  if (!isProActive) {
    return {
      title: '$0 today',
      description: 'Basic has no subscription billing period.',
    }
  }

  if (subscription?.isTrialing) {
    const trialEnd = formatSubscriptionDate(subscription.trialEndsAt || subscription.currentPeriodEnd)
    return {
      title: trialEnd ? `Trial ends ${trialEnd}` : 'Trial active',
      description: 'Add a payment method any time from this page.',
    }
  }

  if (subscription?.cancelAtPeriodEnd || subscription?.isCanceledWithRemainingAccess) {
    const endDate = formatSubscriptionDate(subscription.currentPeriodEnd)
    return {
      title: endDate ? `Access ends ${endDate}` : 'Cancellation scheduled',
      description: 'Resume Pro before the period ends to keep access active.',
    }
  }

  const renewalDate = formatSubscriptionDate(subscription?.currentPeriodEnd)
  return {
    title: renewalDate ? `Renews ${renewalDate}` : 'Subscription active',
    description: 'Plan changes are handled through Stripe or direct interval switching.',
  }
}

function formatBillingInterval(value?: string | null) {
  return value === 'yearly' ? 'Yearly' : 'Monthly'
}

function BillingInvoiceRow({ invoice, method }: { invoice: BillingInvoice; method: string }) {
  return (
    <tr>
      <td data-label="Invoice">
        <strong>{invoice.number || invoice.id}</strong>
      </td>
      <td data-label="Date">{formatBillingDateFromUnix(invoice.created)}</td>
      <td data-label="Payment method">{method}</td>
      <td data-label="Status">
        <span className="status-pill status-income">{invoice.status || 'paid'}</span>
      </td>
      <td data-label="Total" className="align-right amount">{formatBillingInvoiceAmount(invoice)}</td>
      <td data-label="Action" className="action-col receipt-actions">
        {invoice.hosted_invoice_url ? <a className="row-action" href={invoice.hosted_invoice_url} rel="noreferrer" target="_blank">View</a> : null}
        {invoice.invoice_pdf ? <a className="row-action" href={invoice.invoice_pdf} rel="noreferrer" target="_blank">PDF</a> : null}
      </td>
    </tr>
  )
}

function formatPaymentMethod(method?: BillingPaymentMethod | null) {
  if (!method) return 'No payment method yet'
  if (method.type === 'card') {
    return `${method.brand || 'Card'} ending ${method.last4 || '----'}`
  }
  if (method.type === 'us_bank_account') {
    return `${method.bankName || 'Bank account'} ending ${method.last4 || '----'}`
  }
  return method.type || 'Payment method'
}

function readPreferredBillingInterval(): BillingInterval {
  if (typeof window === 'undefined') return 'monthly'
  const saved = window.sessionStorage.getItem('inex-preferred-billing-interval')
  return saved === 'yearly' ? 'yearly' : 'monthly'
}

export default Subscription
