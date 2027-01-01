import type { ConnectionPool, Transaction } from 'mssql';
import { sql } from './db.js';

export type ExportFile = { path: string; label: string; rows: unknown[] };

type BackupTable = {
  path: string;
  label: string;
  table: string;
  selectSql: string;
  deleteSql: string;
  userColumns?: string[];
};

const USER_COLUMNS = ['userId', 'user_id', 'ownerUserId'];

export const BACKUP_TABLES: BackupTable[] = [
  {
    path: 'data/bank-data-provider-connections.json',
    label: 'Bank Connections',
    table: 'BankDataProviderConnections',
    selectSql: `SELECT * FROM dbo.BankDataProviderConnections WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.BankDataProviderConnections WHERE userId = @userId`,
  },
  {
    path: 'data/account-groups.json',
    label: 'Account Groups',
    table: 'AccountGroups',
    selectSql: `SELECT * FROM dbo.AccountGroups WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.AccountGroups WHERE userId = @userId`,
  },
  {
    path: 'data/accounts.json',
    label: 'Accounts',
    table: 'Accounts',
    selectSql: `SELECT * FROM dbo.Accounts WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.Accounts WHERE userId = @userId`,
  },
  {
    path: 'data/account-groupings.json',
    label: 'Account Groupings',
    table: 'AccountGroupings',
    selectSql: `SELECT * FROM dbo.AccountGroupings WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.AccountGroupings WHERE userId = @userId`,
  },
  {
    path: 'data/balances.json',
    label: 'Balances',
    table: 'Balances',
    selectSql: `SELECT b.* FROM dbo.Balances b INNER JOIN dbo.Accounts a ON a.id = b.accountId WHERE a.userId = @userId`,
    deleteSql: `DELETE b FROM dbo.Balances b INNER JOIN dbo.Accounts a ON a.id = b.accountId WHERE a.userId = @userId`,
  },
  {
    path: 'data/account-bank-details.json',
    label: 'Account Bank Details',
    table: 'AccountBankDetails',
    selectSql: `SELECT * FROM dbo.AccountBankDetails WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.AccountBankDetails WHERE userId = @userId`,
  },
  {
    path: 'data/debit-cards.json',
    label: 'Debit Cards',
    table: 'DebitCards',
    selectSql: `SELECT * FROM dbo.DebitCards WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.DebitCards WHERE userId = @userId`,
  },
  {
    path: 'data/asset-details.json',
    label: 'Asset Details',
    table: 'AssetDetails',
    selectSql: `SELECT * FROM dbo.AssetDetails WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.AssetDetails WHERE userId = @userId`,
  },
  {
    path: 'data/vehicles.json',
    label: 'Vehicles',
    table: 'Vehicles',
    selectSql: `SELECT * FROM dbo.Vehicles WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.Vehicles WHERE userId = @userId`,
  },
  {
    path: 'data/vehicle-details.json',
    label: 'Vehicle Details',
    table: 'VehicleDetails',
    selectSql: `SELECT d.* FROM dbo.VehicleDetails d INNER JOIN dbo.Vehicles v ON v.id = d.vehicleId WHERE v.userId = @userId`,
    deleteSql: `DELETE d FROM dbo.VehicleDetails d INNER JOIN dbo.Vehicles v ON v.id = d.vehicleId WHERE v.userId = @userId`,
  },
  {
    path: 'data/loan-details.json',
    label: 'Loans',
    table: 'LoanDetails',
    selectSql: `SELECT * FROM dbo.LoanDetails WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.LoanDetails WHERE userId = @userId`,
  },
  {
    path: 'data/categories.json',
    label: 'Categories',
    table: 'Categories',
    selectSql: `SELECT * FROM dbo.Categories WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.Categories WHERE userId = @userId`,
  },
  {
    path: 'data/app-user-categories.json',
    label: 'App User Categories',
    table: 'AppUserCategories',
    selectSql: `SELECT * FROM dbo.AppUserCategories WHERE user_id = @userId`,
    deleteSql: `DELETE FROM dbo.AppUserCategories WHERE user_id = @userId`,
    userColumns: ['user_id'],
  },
  {
    path: 'data/tags.json',
    label: 'Tags',
    table: 'Tags',
    selectSql: `SELECT * FROM dbo.Tags WHERE user_id = @userId`,
    deleteSql: `DELETE FROM dbo.Tags WHERE user_id = @userId`,
    userColumns: ['user_id'],
  },
  {
    path: 'data/tag-reminders.json',
    label: 'Tag Reminders',
    table: 'TagReminders',
    selectSql: `SELECT * FROM dbo.TagReminders WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.TagReminders WHERE userId = @userId`,
  },
  {
    path: 'data/category-tags.json',
    label: 'Category Tags',
    table: 'CategoryTags',
    selectSql: `SELECT ct.* FROM dbo.CategoryTags ct INNER JOIN dbo.Categories c ON c.id = ct.categoryId WHERE c.userId = @userId`,
    deleteSql: `DELETE ct FROM dbo.CategoryTags ct INNER JOIN dbo.Categories c ON c.id = ct.categoryId WHERE c.userId = @userId`,
  },
  {
    path: 'data/payees.json',
    label: 'Payees',
    table: 'Payees',
    selectSql: `SELECT * FROM dbo.Payees WHERE user_id = @userId`,
    deleteSql: `DELETE FROM dbo.Payees WHERE user_id = @userId`,
    userColumns: ['user_id'],
  },
  {
    path: 'data/payee-aliases.json',
    label: 'Payee Aliases',
    table: 'PayeeAliases',
    selectSql: `SELECT * FROM dbo.PayeeAliases WHERE user_id = @userId`,
    deleteSql: `DELETE FROM dbo.PayeeAliases WHERE user_id = @userId`,
    userColumns: ['user_id'],
  },
  {
    path: 'data/payee-tags.json',
    label: 'Payee Tags',
    table: 'PayeeTags',
    selectSql: `SELECT * FROM dbo.PayeeTags WHERE user_id = @userId`,
    deleteSql: `DELETE FROM dbo.PayeeTags WHERE user_id = @userId`,
    userColumns: ['user_id'],
  },
  {
    path: 'data/payee-ignored-names.json',
    label: 'Payee Ignored Names',
    table: 'PayeeIgnoredNames',
    selectSql: `SELECT * FROM dbo.PayeeIgnoredNames WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.PayeeIgnoredNames WHERE userId = @userId`,
  },
  {
    path: 'data/payee-settings.json',
    label: 'Payee Settings',
    table: 'PayeeSettings',
    selectSql: `SELECT * FROM dbo.PayeeSettings WHERE user_id = @userId`,
    deleteSql: `DELETE FROM dbo.PayeeSettings WHERE user_id = @userId`,
    userColumns: ['user_id'],
  },
  {
    path: 'data/transactions.json',
    label: 'Transactions',
    table: 'Transactions',
    selectSql: `SELECT * FROM dbo.Transactions WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.Transactions WHERE userId = @userId`,
  },
  {
    path: 'data/transaction-tags.json',
    label: 'Transaction Tags',
    table: 'TransactionTags',
    selectSql: `SELECT tt.* FROM dbo.TransactionTags tt INNER JOIN dbo.Transactions t ON t.id = tt.transactionId WHERE t.userId = @userId`,
    deleteSql: `DELETE tt FROM dbo.TransactionTags tt INNER JOIN dbo.Transactions t ON t.id = tt.transactionId WHERE t.userId = @userId`,
  },
  {
    path: 'data/transaction-splits.json',
    label: 'Transaction Splits',
    table: 'TransactionSplits',
    selectSql: `SELECT * FROM dbo.TransactionSplits WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.TransactionSplits WHERE userId = @userId`,
  },
  {
    path: 'data/transaction-split-tags.json',
    label: 'Transaction Split Tags',
    table: 'TransactionSplitTags',
    selectSql: `SELECT st.* FROM dbo.TransactionSplitTags st INNER JOIN dbo.TransactionSplits s ON s.id = st.splitId WHERE s.userId = @userId`,
    deleteSql: `DELETE st FROM dbo.TransactionSplitTags st INNER JOIN dbo.TransactionSplits s ON s.id = st.splitId WHERE s.userId = @userId`,
  },
  {
    path: 'data/transaction-attachments.json',
    label: 'Transaction Attachments',
    table: 'TransactionAttachments',
    selectSql: `SELECT * FROM dbo.TransactionAttachments WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.TransactionAttachments WHERE userId = @userId`,
  },
  {
    path: 'data/transaction-groups.json',
    label: 'Transaction Groups',
    table: 'TransactionGroups',
    selectSql: `SELECT * FROM dbo.TransactionGroups WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.TransactionGroups WHERE userId = @userId`,
  },
  {
    path: 'data/transaction-group-items.json',
    label: 'Transaction Group Items',
    table: 'TransactionGroupItems',
    selectSql: `SELECT i.* FROM dbo.TransactionGroupItems i INNER JOIN dbo.TransactionGroups g ON g.id = i.groupId WHERE g.userId = @userId`,
    deleteSql: `DELETE i FROM dbo.TransactionGroupItems i INNER JOIN dbo.TransactionGroups g ON g.id = i.groupId WHERE g.userId = @userId`,
  },
  {
    path: 'data/transaction-templates.json',
    label: 'Transaction Templates',
    table: 'TransactionTemplates',
    selectSql: `SELECT * FROM dbo.TransactionTemplates WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.TransactionTemplates WHERE userId = @userId`,
  },
  {
    path: 'data/transaction-template-tags.json',
    label: 'Transaction Template Tags',
    table: 'TransactionTemplateTags',
    selectSql: `SELECT tt.* FROM dbo.TransactionTemplateTags tt INNER JOIN dbo.TransactionTemplates t ON t.id = tt.templateId WHERE t.userId = @userId`,
    deleteSql: `DELETE tt FROM dbo.TransactionTemplateTags tt INNER JOIN dbo.TransactionTemplates t ON t.id = tt.templateId WHERE t.userId = @userId`,
  },
  {
    path: 'data/transaction-automations.json',
    label: 'Transaction Automations',
    table: 'TransactionAutomations',
    selectSql: `SELECT * FROM dbo.TransactionAutomations WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.TransactionAutomations WHERE userId = @userId`,
  },
  {
    path: 'data/refund-transactions.json',
    label: 'Refund Transactions',
    table: 'RefundTransactions',
    selectSql: `SELECT * FROM dbo.RefundTransactions WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.RefundTransactions WHERE userId = @userId`,
  },
  {
    path: 'data/import-batches.json',
    label: 'Import Batches',
    table: 'ImportBatches',
    selectSql: `SELECT * FROM dbo.ImportBatches WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.ImportBatches WHERE userId = @userId`,
  },
  {
    path: 'data/import-batch-account-effects.json',
    label: 'Import Batch Account Effects',
    table: 'ImportBatchAccountEffects',
    selectSql: `SELECT e.* FROM dbo.ImportBatchAccountEffects e INNER JOIN dbo.ImportBatches b ON b.id = e.importBatchId WHERE b.userId = @userId`,
    deleteSql: `DELETE e FROM dbo.ImportBatchAccountEffects e INNER JOIN dbo.ImportBatches b ON b.id = e.importBatchId WHERE b.userId = @userId`,
  },
  {
    path: 'data/transfer-suggestion-dismissals.json',
    label: 'Transfer Suggestion Dismissals',
    table: 'TransferSuggestionDismissals',
    selectSql: `SELECT * FROM dbo.TransferSuggestionDismissals WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.TransferSuggestionDismissals WHERE userId = @userId`,
  },
  {
    path: 'data/budget-plans.json',
    label: 'Budget Plans',
    table: 'BudgetPlans',
    selectSql: `SELECT * FROM dbo.BudgetPlans WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.BudgetPlans WHERE userId = @userId`,
  },
  {
    path: 'data/budget-plan-accounts.json',
    label: 'Budget Plan Accounts',
    table: 'BudgetPlanAccounts',
    selectSql: `SELECT a.* FROM dbo.BudgetPlanAccounts a INNER JOIN dbo.BudgetPlans p ON p.id = a.planId WHERE p.userId = @userId`,
    deleteSql: `DELETE a FROM dbo.BudgetPlanAccounts a INNER JOIN dbo.BudgetPlans p ON p.id = a.planId WHERE p.userId = @userId`,
  },
  {
    path: 'data/budget-line-groups.json',
    label: 'Budget Line Groups',
    table: 'BudgetLineGroups',
    selectSql: `SELECT g.* FROM dbo.BudgetLineGroups g INNER JOIN dbo.BudgetPlans p ON p.id = g.planId WHERE p.userId = @userId`,
    deleteSql: `DELETE g FROM dbo.BudgetLineGroups g INNER JOIN dbo.BudgetPlans p ON p.id = g.planId WHERE p.userId = @userId`,
  },
  {
    path: 'data/budget-lines.json',
    label: 'Budget Lines',
    table: 'BudgetLines',
    selectSql: `SELECT l.* FROM dbo.BudgetLines l INNER JOIN dbo.BudgetPlans p ON p.id = l.planId WHERE p.userId = @userId`,
    deleteSql: `DELETE l FROM dbo.BudgetLines l INNER JOIN dbo.BudgetPlans p ON p.id = l.planId WHERE p.userId = @userId`,
  },
  {
    path: 'data/budget-periods.json',
    label: 'Budget Periods',
    table: 'BudgetPeriods',
    selectSql: `SELECT pds.* FROM dbo.BudgetPeriods pds INNER JOIN dbo.BudgetPlans p ON p.id = pds.planId WHERE p.userId = @userId`,
    deleteSql: `DELETE pds FROM dbo.BudgetPeriods pds INNER JOIN dbo.BudgetPlans p ON p.id = pds.planId WHERE p.userId = @userId`,
  },
  {
    path: 'data/budget-line-categories.json',
    label: 'Budget Line Categories',
    table: 'BudgetLineCategories',
    selectSql: `SELECT c.* FROM dbo.BudgetLineCategories c INNER JOIN dbo.BudgetLines l ON l.id = c.lineId INNER JOIN dbo.BudgetPlans p ON p.id = l.planId WHERE p.userId = @userId`,
    deleteSql: `DELETE c FROM dbo.BudgetLineCategories c INNER JOIN dbo.BudgetLines l ON l.id = c.lineId INNER JOIN dbo.BudgetPlans p ON p.id = l.planId WHERE p.userId = @userId`,
  },
  {
    path: 'data/budget-line-goals.json',
    label: 'Budget Line Goals',
    table: 'BudgetLineGoals',
    selectSql: `SELECT g.* FROM dbo.BudgetLineGoals g INNER JOIN dbo.BudgetLines l ON l.id = g.lineId INNER JOIN dbo.BudgetPlans p ON p.id = l.planId WHERE p.userId = @userId`,
    deleteSql: `DELETE g FROM dbo.BudgetLineGoals g INNER JOIN dbo.BudgetLines l ON l.id = g.lineId INNER JOIN dbo.BudgetPlans p ON p.id = l.planId WHERE p.userId = @userId`,
  },
  {
    path: 'data/budget-line-notes.json',
    label: 'Budget Line Notes',
    table: 'BudgetLineNotes',
    selectSql: `SELECT n.* FROM dbo.BudgetLineNotes n INNER JOIN dbo.BudgetLines l ON l.id = n.lineId INNER JOIN dbo.BudgetPlans p ON p.id = l.planId WHERE p.userId = @userId`,
    deleteSql: `DELETE n FROM dbo.BudgetLineNotes n INNER JOIN dbo.BudgetLines l ON l.id = n.lineId INNER JOIN dbo.BudgetPlans p ON p.id = l.planId WHERE p.userId = @userId`,
  },
  {
    path: 'data/budget-assignments.json',
    label: 'Budget Assignments',
    table: 'BudgetAssignments',
    selectSql: `SELECT a.* FROM dbo.BudgetAssignments a INNER JOIN dbo.BudgetLines l ON l.id = a.lineId INNER JOIN dbo.BudgetPlans p ON p.id = l.planId WHERE p.userId = @userId`,
    deleteSql: `DELETE a FROM dbo.BudgetAssignments a INNER JOIN dbo.BudgetLines l ON l.id = a.lineId INNER JOIN dbo.BudgetPlans p ON p.id = l.planId WHERE p.userId = @userId`,
  },
  {
    path: 'data/goals.json',
    label: 'Goals',
    table: 'Goals',
    selectSql: `SELECT * FROM dbo.Goals WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.Goals WHERE userId = @userId`,
  },
  {
    path: 'data/goal-accounts.json',
    label: 'Goal Accounts',
    table: 'GoalAccounts',
    selectSql: `SELECT ga.* FROM dbo.GoalAccounts ga INNER JOIN dbo.Goals g ON g.id = ga.goalId WHERE g.userId = @userId`,
    deleteSql: `DELETE ga FROM dbo.GoalAccounts ga INNER JOIN dbo.Goals g ON g.id = ga.goalId WHERE g.userId = @userId`,
  },
  {
    path: 'data/portfolios.json',
    label: 'Portfolios',
    table: 'Portfolios',
    selectSql: `SELECT * FROM dbo.Portfolios WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.Portfolios WHERE userId = @userId`,
  },
  {
    path: 'data/holdings.json',
    label: 'Holdings',
    table: 'Holdings',
    selectSql: `SELECT h.* FROM dbo.Holdings h INNER JOIN dbo.Portfolios p ON p.id = h.portfolioId WHERE p.userId = @userId`,
    deleteSql: `DELETE h FROM dbo.Holdings h INNER JOIN dbo.Portfolios p ON p.id = h.portfolioId WHERE p.userId = @userId`,
  },
  {
    path: 'data/investment-transactions.json',
    label: 'Investment Transactions',
    table: 'InvestmentTransactions',
    selectSql: `SELECT t.* FROM dbo.InvestmentTransactions t INNER JOIN dbo.Portfolios p ON p.id = t.portfolioId WHERE p.userId = @userId`,
    deleteSql: `DELETE t FROM dbo.InvestmentTransactions t INNER JOIN dbo.Portfolios p ON p.id = t.portfolioId WHERE p.userId = @userId`,
  },
  {
    path: 'data/portfolio-balances.json',
    label: 'Portfolio Balances',
    table: 'PortfolioBalances',
    selectSql: `SELECT b.* FROM dbo.PortfolioBalances b INNER JOIN dbo.Portfolios p ON p.id = b.portfolioId WHERE p.userId = @userId`,
    deleteSql: `DELETE b FROM dbo.PortfolioBalances b INNER JOIN dbo.Portfolios p ON p.id = b.portfolioId WHERE p.userId = @userId`,
  },
  {
    path: 'data/portfolio-transfers.json',
    label: 'Portfolio Transfers',
    table: 'PortfolioTransfers',
    selectSql: `SELECT * FROM dbo.PortfolioTransfers WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.PortfolioTransfers WHERE userId = @userId`,
  },
  {
    path: 'data/watchlist-sections.json',
    label: 'Watchlist Sections',
    table: 'WatchlistSections',
    selectSql: `SELECT s.* FROM dbo.WatchlistSections s INNER JOIN dbo.Portfolios p ON p.id = s.portfolioId WHERE p.userId = @userId`,
    deleteSql: `DELETE s FROM dbo.WatchlistSections s INNER JOIN dbo.Portfolios p ON p.id = s.portfolioId WHERE p.userId = @userId`,
  },
  {
    path: 'data/watchlist-items.json',
    label: 'Watchlist Items',
    table: 'WatchlistItems',
    selectSql: `SELECT w.* FROM dbo.WatchlistItems w INNER JOIN dbo.Portfolios p ON p.id = w.portfolioId WHERE p.userId = @userId`,
    deleteSql: `DELETE w FROM dbo.WatchlistItems w INNER JOIN dbo.Portfolios p ON p.id = w.portfolioId WHERE p.userId = @userId`,
  },
  {
    path: 'data/watchlist-alerts.json',
    label: 'Watchlist Alerts',
    table: 'WatchlistAlerts',
    selectSql: `SELECT a.* FROM dbo.WatchlistAlerts a INNER JOIN dbo.WatchlistItems w ON w.id = a.itemId INNER JOIN dbo.Portfolios p ON p.id = w.portfolioId WHERE p.userId = @userId`,
    deleteSql: `DELETE a FROM dbo.WatchlistAlerts a INNER JOIN dbo.WatchlistItems w ON w.id = a.itemId INNER JOIN dbo.Portfolios p ON p.id = w.portfolioId WHERE p.userId = @userId`,
  },
  {
    path: 'data/fixed-deposits.json',
    label: 'Fixed Deposits',
    table: 'FixedDeposits',
    selectSql: `SELECT * FROM dbo.FixedDeposits WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.FixedDeposits WHERE userId = @userId`,
  },
  {
    path: 'data/venture-platforms.json',
    label: 'Venture Platforms',
    table: 'VenturePlatforms',
    selectSql: `SELECT * FROM dbo.VenturePlatforms WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.VenturePlatforms WHERE userId = @userId`,
  },
  {
    path: 'data/venture-deals.json',
    label: 'Venture Deals',
    table: 'VentureDeals',
    selectSql: `SELECT * FROM dbo.VentureDeals WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.VentureDeals WHERE userId = @userId`,
  },
  {
    path: 'data/venture-events.json',
    label: 'Venture Events',
    table: 'VentureEvents',
    selectSql: `SELECT * FROM dbo.VentureEvents WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.VentureEvents WHERE userId = @userId`,
  },
  {
    path: 'data/venture-event-links.json',
    label: 'Venture Event Links',
    table: 'VentureEventLinks',
    selectSql: `SELECT l.* FROM dbo.VentureEventLinks l INNER JOIN dbo.VentureEvents e ON e.id = l.ventureEventId WHERE e.userId = @userId`,
    deleteSql: `DELETE l FROM dbo.VentureEventLinks l INNER JOIN dbo.VentureEvents e ON e.id = l.ventureEventId WHERE e.userId = @userId`,
  },
  {
    path: 'data/trackers.json',
    label: 'Trackers',
    table: 'Trackers',
    selectSql: `SELECT * FROM dbo.Trackers WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.Trackers WHERE userId = @userId`,
  },
  {
    path: 'data/tracker-categories.json',
    label: 'Tracker Categories',
    table: 'TrackerCategories',
    selectSql: `SELECT c.* FROM dbo.TrackerCategories c INNER JOIN dbo.Trackers t ON t.id = c.trackerId WHERE t.userId = @userId`,
    deleteSql: `DELETE c FROM dbo.TrackerCategories c INNER JOIN dbo.Trackers t ON t.id = c.trackerId WHERE t.userId = @userId`,
  },
  {
    path: 'data/tracker-tags.json',
    label: 'Tracker Tags',
    table: 'TrackerTags',
    selectSql: `SELECT c.* FROM dbo.TrackerTags c INNER JOIN dbo.Trackers t ON t.id = c.trackerId WHERE t.userId = @userId`,
    deleteSql: `DELETE c FROM dbo.TrackerTags c INNER JOIN dbo.Trackers t ON t.id = c.trackerId WHERE t.userId = @userId`,
  },
  {
    path: 'data/tracker-lines.json',
    label: 'Tracker Lines',
    table: 'TrackerLines',
    selectSql: `SELECT l.* FROM dbo.TrackerLines l INNER JOIN dbo.Trackers t ON t.id = l.trackerId WHERE t.userId = @userId`,
    deleteSql: `DELETE l FROM dbo.TrackerLines l INNER JOIN dbo.Trackers t ON t.id = l.trackerId WHERE t.userId = @userId`,
  },
  {
    path: 'data/tracker-line-categories.json',
    label: 'Tracker Line Categories',
    table: 'TrackerLineCategories',
    selectSql: `SELECT c.* FROM dbo.TrackerLineCategories c INNER JOIN dbo.TrackerLines l ON l.id = c.lineId INNER JOIN dbo.Trackers t ON t.id = l.trackerId WHERE t.userId = @userId`,
    deleteSql: `DELETE c FROM dbo.TrackerLineCategories c INNER JOIN dbo.TrackerLines l ON l.id = c.lineId INNER JOIN dbo.Trackers t ON t.id = l.trackerId WHERE t.userId = @userId`,
  },
  {
    path: 'data/tracker-transactions.json',
    label: 'Tracker Transactions',
    table: 'TrackerTransactions',
    selectSql: `SELECT x.* FROM dbo.TrackerTransactions x INNER JOIN dbo.Trackers t ON t.id = x.trackerId WHERE t.userId = @userId`,
    deleteSql: `DELETE x FROM dbo.TrackerTransactions x INNER JOIN dbo.Trackers t ON t.id = x.trackerId WHERE t.userId = @userId`,
  },
  {
    path: 'data/tracker-suggestions.json',
    label: 'Tracker Suggestions',
    table: 'TrackerSuggestions',
    selectSql: `SELECT s.* FROM dbo.TrackerSuggestions s INNER JOIN dbo.Trackers t ON t.id = s.trackerId WHERE t.userId = @userId`,
    deleteSql: `DELETE s FROM dbo.TrackerSuggestions s INNER JOIN dbo.Trackers t ON t.id = s.trackerId WHERE t.userId = @userId`,
  },
  {
    path: 'data/app-user-trackers.json',
    label: 'App User Trackers',
    table: 'AppUserTrackers',
    selectSql: `SELECT * FROM dbo.AppUserTrackers WHERE user_id = @userId`,
    deleteSql: `DELETE FROM dbo.AppUserTrackers WHERE user_id = @userId`,
    userColumns: ['user_id'],
  },
  {
    path: 'data/payment-subscriptions.json',
    label: 'Payment Subscriptions',
    table: 'PaymentSubscriptions',
    selectSql: `SELECT * FROM dbo.PaymentSubscriptions WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.PaymentSubscriptions WHERE userId = @userId`,
  },
  {
    path: 'data/payment-charges.json',
    label: 'Payment Charges',
    table: 'PaymentCharges',
    selectSql: `SELECT * FROM dbo.PaymentCharges WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.PaymentCharges WHERE userId = @userId`,
  },
  {
    path: 'data/payment-records.json',
    label: 'Payment Records',
    table: 'PaymentRecords',
    selectSql: `SELECT * FROM dbo.PaymentRecords WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.PaymentRecords WHERE userId = @userId`,
  },
  {
    path: 'data/payment-reminder-rules.json',
    label: 'Payment Reminder Rules',
    table: 'PaymentReminderRules',
    selectSql: `SELECT * FROM dbo.PaymentReminderRules WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.PaymentReminderRules WHERE userId = @userId`,
  },
  {
    path: 'data/subscriptions.json',
    label: 'Subscriptions',
    table: 'Subscriptions',
    selectSql: `SELECT * FROM dbo.Subscriptions WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.Subscriptions WHERE userId = @userId`,
  },
  {
    path: 'data/subscription-tags.json',
    label: 'Subscription Tags',
    table: 'SubscriptionTags',
    selectSql: `SELECT st.* FROM dbo.SubscriptionTags st INNER JOIN dbo.Subscriptions s ON s.id = st.subscriptionId WHERE s.userId = @userId`,
    deleteSql: `DELETE st FROM dbo.SubscriptionTags st INNER JOIN dbo.Subscriptions s ON s.id = st.subscriptionId WHERE s.userId = @userId`,
  },
  {
    path: 'data/subscription-transactions.json',
    label: 'Subscription Transactions',
    table: 'SubscriptionTransactions',
    selectSql: `SELECT st.* FROM dbo.SubscriptionTransactions st INNER JOIN dbo.Subscriptions s ON s.id = st.subscriptionId WHERE s.userId = @userId`,
    deleteSql: `DELETE st FROM dbo.SubscriptionTransactions st INNER JOIN dbo.Subscriptions s ON s.id = st.subscriptionId WHERE s.userId = @userId`,
  },
  {
    path: 'data/subscription-periods.json',
    label: 'Subscription Periods',
    table: 'SubscriptionPeriods',
    selectSql: `SELECT sp.* FROM dbo.SubscriptionPeriods sp INNER JOIN dbo.Subscriptions s ON s.id = sp.subscriptionId WHERE s.userId = @userId`,
    deleteSql: `DELETE sp FROM dbo.SubscriptionPeriods sp INNER JOIN dbo.Subscriptions s ON s.id = sp.subscriptionId WHERE s.userId = @userId`,
  },
  {
    path: 'data/subscription-period-notifications.json',
    label: 'Subscription Period Notifications',
    table: 'SubscriptionPeriodNotifications',
    selectSql: `SELECT n.* FROM dbo.SubscriptionPeriodNotifications n INNER JOIN dbo.SubscriptionPeriods sp ON sp.id = n.periodId INNER JOIN dbo.Subscriptions s ON s.id = sp.subscriptionId WHERE s.userId = @userId`,
    deleteSql: `DELETE n FROM dbo.SubscriptionPeriodNotifications n INNER JOIN dbo.SubscriptionPeriods sp ON sp.id = n.periodId INNER JOIN dbo.Subscriptions s ON s.id = sp.subscriptionId WHERE s.userId = @userId`,
  },
  {
    path: 'data/subscription-candidates.json',
    label: 'Subscription Candidates',
    table: 'SubscriptionCandidates',
    selectSql: `SELECT * FROM dbo.SubscriptionCandidates WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.SubscriptionCandidates WHERE userId = @userId`,
  },
  {
    path: 'data/cibil-reports.json',
    label: 'CIBIL Reports',
    table: 'CibilReports',
    selectSql: `SELECT * FROM dbo.CibilReports WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.CibilReports WHERE userId = @userId`,
  },
  {
    path: 'data/cibil-report-records.json',
    label: 'CIBIL Report Records',
    table: 'CibilReportRecords',
    selectSql: `SELECT * FROM dbo.CibilReportRecords WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.CibilReportRecords WHERE userId = @userId`,
  },
  {
    path: 'data/users-currencies.json',
    label: 'Users Currencies',
    table: 'AppUserCurrencies',
    selectSql: `SELECT * FROM dbo.AppUserCurrencies WHERE user_id = @userId`,
    deleteSql: `DELETE FROM dbo.AppUserCurrencies WHERE user_id = @userId`,
    userColumns: ['user_id'],
  },
  {
    path: 'data/user-exchange-rates.json',
    label: 'User Exchange Rates',
    table: 'UserExchangeRates',
    selectSql: `SELECT * FROM dbo.UserExchangeRates WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.UserExchangeRates WHERE userId = @userId`,
  },
  {
    path: 'data/user-settings.json',
    label: 'User Settings',
    table: 'UserSettings',
    selectSql: `SELECT * FROM dbo.UserSettings WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.UserSettings WHERE userId = @userId`,
  },
  {
    path: 'data/user-appearance.json',
    label: 'User Appearance',
    table: 'UserAppearance',
    selectSql: `SELECT * FROM dbo.UserAppearance WHERE user_id = @userId`,
    deleteSql: `DELETE FROM dbo.UserAppearance WHERE user_id = @userId`,
    userColumns: ['user_id'],
  },
  {
    path: 'data/user-themes.json',
    label: 'User Themes',
    table: 'UserThemes',
    selectSql: `SELECT * FROM dbo.UserThemes WHERE user_id = @userId`,
    deleteSql: `DELETE FROM dbo.UserThemes WHERE user_id = @userId`,
    userColumns: ['user_id'],
  },
  {
    path: 'data/ai-models.json',
    label: 'AI Models',
    table: 'AppUserAiModels',
    selectSql: `SELECT * FROM dbo.AppUserAiModels WHERE user_id = @userId`,
    deleteSql: `DELETE FROM dbo.AppUserAiModels WHERE user_id = @userId`,
    userColumns: ['user_id'],
  },
  {
    path: 'data/mcp-connectors.json',
    label: 'MCP Connectors',
    table: 'AppUserMcpConnectors',
    selectSql: `SELECT * FROM dbo.AppUserMcpConnectors WHERE user_id = @userId`,
    deleteSql: `DELETE FROM dbo.AppUserMcpConnectors WHERE user_id = @userId`,
    userColumns: ['user_id'],
  },
  {
    path: 'data/notifications.json',
    label: 'Notifications',
    table: 'Notifications',
    selectSql: `SELECT * FROM dbo.Notifications WHERE userId = @userId`,
    deleteSql: `DELETE FROM dbo.Notifications WHERE userId = @userId`,
  },
  {
    path: 'data/resource-shares.json',
    label: 'Resource Shares',
    table: 'ResourceShares',
    selectSql: `SELECT * FROM dbo.ResourceShares WHERE ownerUserId = @userId`,
    deleteSql: `DELETE FROM dbo.ResourceShares WHERE ownerUserId = @userId`,
    userColumns: ['ownerUserId'],
  },
  {
    path: 'data/share-invitations.json',
    label: 'Share Invitations',
    table: 'ShareInvitations',
    selectSql: `SELECT * FROM dbo.ShareInvitations WHERE ownerUserId = @userId`,
    deleteSql: `DELETE FROM dbo.ShareInvitations WHERE ownerUserId = @userId`,
    userColumns: ['ownerUserId'],
  },
];

async function tableExists(pool: ConnectionPool, table: string): Promise<boolean> {
  const result = await pool
    .request()
    .input('table', sql.NVarChar(128), table)
    .query(`SELECT OBJECT_ID(N'dbo.' + @table, N'U') AS id`);
  return Boolean(result.recordset?.[0]?.id);
}

function serializeValue(value: unknown): unknown {
  if (Buffer.isBuffer(value)) return { $binary: value.toString('base64') };
  if (value instanceof Date) return value.toISOString();
  return value;
}

function serializeRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map((row) => {
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) next[key] = serializeValue(value);
    return next;
  });
}

export async function collectBackupTables(
  pool: ConnectionPool,
  userId: number
): Promise<ExportFile[]> {
  const files: ExportFile[] = [];
  for (const spec of BACKUP_TABLES) {
    if (!(await tableExists(pool, spec.table))) {
      files.push({ path: spec.path, label: spec.label, rows: [] });
      continue;
    }
    try {
      const result = await pool.request().input('userId', sql.Int, userId).query(spec.selectSql);
      files.push({
        path: spec.path,
        label: spec.label,
        rows: serializeRows((result.recordset || []) as Record<string, unknown>[]),
      });
    } catch (error) {
      console.error(`[backup] failed to collect ${spec.table}`, error);
      files.push({ path: spec.path, label: spec.label, rows: [] });
    }
  }
  return files;
}

function orderByParent(
  rows: Record<string, unknown>[],
  idKey: string,
  parentKey: string
): Record<string, unknown>[] {
  const remaining = [...rows];
  const ordered: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  const idOf = (row: Record<string, unknown>) => String(row[idKey] || '').replace(/[{}]/g, '').toLowerCase();
  while (remaining.length) {
    const ready = remaining.filter((row) => {
      const parent = String(row[parentKey] || '').replace(/[{}]/g, '').toLowerCase();
      return !parent || seen.has(parent) || !remaining.some((other) => idOf(other) === parent);
    });
    if (!ready.length) {
      ordered.push(...remaining);
      break;
    }
    for (const row of ready) {
      ordered.push(row);
      seen.add(idOf(row));
    }
    const readyIds = new Set(ready.map(idOf));
    for (let i = remaining.length - 1; i >= 0; i -= 1) {
      if (readyIds.has(idOf(remaining[i]))) remaining.splice(i, 1);
    }
  }
  return ordered;
}

function parseJsonArray(raw: string | undefined): Record<string, unknown>[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

type ColumnMeta = {
  name: string;
  type: string;
  identity: boolean;
  computed: boolean;
};

async function loadColumns(tx: Transaction, table: string): Promise<ColumnMeta[]> {
  const result = await new sql.Request(tx)
    .input('table', sql.NVarChar(128), table)
    .query(`
      SELECT c.name, ty.name AS typeName, c.is_identity AS isIdentity, c.is_computed AS isComputed
      FROM sys.columns c
      INNER JOIN sys.types ty ON ty.user_type_id = c.user_type_id
      WHERE c.object_id = OBJECT_ID(N'dbo.' + @table)
      ORDER BY c.column_id
    `);
  return (result.recordset || []).map((row) => ({
    name: String(row.name),
    type: String(row.typeName),
    identity: Boolean(row.isIdentity),
    computed: Boolean(row.isComputed),
  }));
}

function sqlTypeFor(typeName: string) {
  switch (typeName) {
    case 'int':
    case 'smallint':
    case 'tinyint':
      return sql.Int;
    case 'bigint':
      return sql.BigInt;
    case 'bit':
      return sql.Bit;
    case 'decimal':
    case 'numeric':
    case 'money':
    case 'smallmoney':
      return sql.Decimal(18, 6);
    case 'float':
    case 'real':
      return sql.Float;
    case 'date':
      return sql.Date;
    case 'datetime':
    case 'datetime2':
    case 'smalldatetime':
    case 'datetimeoffset':
      return sql.DateTime2;
    case 'uniqueidentifier':
      return sql.UniqueIdentifier;
    case 'varbinary':
    case 'binary':
    case 'image':
      return sql.VarBinary(sql.MAX);
    default:
      return sql.NVarChar(sql.MAX);
  }
}

function coerceValue(typeName: string, value: unknown): unknown {
  if (value === undefined) return null;
  if (value === null) return null;
  if (typeof value === 'object' && value && '$binary' in (value as Record<string, unknown>)) {
    return Buffer.from(String((value as { $binary: string }).$binary), 'base64');
  }
  if (typeName === 'bit') return value === true || value === 1 || value === '1' || value === 'true' ? 1 : 0;
  if (['date', 'datetime', 'datetime2', 'smalldatetime', 'datetimeoffset'].includes(typeName)) {
    const date = value instanceof Date ? value : new Date(String(value));
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (['int', 'smallint', 'tinyint', 'bigint'].includes(typeName)) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  if (['decimal', 'numeric', 'money', 'smallmoney', 'float', 'real'].includes(typeName)) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  if (typeName === 'uniqueidentifier') {
    const raw = String(value).replace(/[{}]/g, '').trim();
    return raw || null;
  }
  if (typeof value === 'object') return JSON.stringify(value);
  return value;
}

export async function restoreBackupTables(
  pool: ConnectionPool,
  userId: number,
  files: Map<string, string>
): Promise<Record<string, number>> {
  const restored: Record<string, number> = {};
  const present = BACKUP_TABLES.filter((spec) => files.has(spec.path));
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const run = async (query: string) => {
      await new sql.Request(tx).input('userId', sql.Int, userId).query(query);
    };

    for (const spec of [...present].reverse()) {
      const exists = await new sql.Request(tx)
        .input('table', sql.NVarChar(128), spec.table)
        .query(`SELECT OBJECT_ID(N'dbo.' + @table, N'U') AS id`);
      if (!exists.recordset?.[0]?.id) continue;
      await run(spec.deleteSql);
    }

    for (const spec of present) {
      const exists = await new sql.Request(tx)
        .input('table', sql.NVarChar(128), spec.table)
        .query(`SELECT OBJECT_ID(N'dbo.' + @table, N'U') AS id`);
      if (!exists.recordset?.[0]?.id) continue;

      let rows = parseJsonArray(files.get(spec.path));
      if (spec.table === 'AccountGroups') rows = orderByParent(rows, 'id', 'parentGroupId');
      if (spec.table === 'Categories') rows = orderByParent(rows, 'id', 'parentId');
      const columns = (await loadColumns(tx, spec.table)).filter((col) => !col.computed);
      const identity = columns.some((col) => col.identity);
      if (identity) {
        await new sql.Request(tx).query(`SET IDENTITY_INSERT dbo.[${spec.table}] ON`);
      }

      const userColumns = spec.userColumns || USER_COLUMNS;
      for (const row of rows) {
        const usable = columns.filter((col) => Object.prototype.hasOwnProperty.call(row, col.name) || userColumns.includes(col.name));
        if (!usable.length) continue;
        const req = new sql.Request(tx);
        const names: string[] = [];
        const params: string[] = [];
        usable.forEach((col, index) => {
          const param = `p${index}`;
          names.push(`[${col.name}]`);
          params.push(`@${param}`);
          let value = row[col.name];
          if (userColumns.includes(col.name)) value = userId;
          req.input(param, sqlTypeFor(col.type) as never, coerceValue(col.type, value));
        });
        await req.query(`INSERT INTO dbo.[${spec.table}] (${names.join(', ')}) VALUES (${params.join(', ')})`);
      }

      if (identity) {
        await new sql.Request(tx).query(`SET IDENTITY_INSERT dbo.[${spec.table}] OFF`);
      }
      restored[spec.label] = rows.length;
    }

    await tx.commit();
    return restored;
  } catch (error) {
    await tx.rollback();
    throw error;
  }
}
