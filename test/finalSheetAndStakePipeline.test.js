'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { generateFinalSheet } = require('../services/finalSheetEngine');

function oid() {
  return new mongoose.Types.ObjectId();
}

test('Final Sheet includes direct child bettors of superadmin and balances Green === Red', async () => {
  const saId = oid();
  const fs123Id = oid();
  const akjId = oid();

  const superadmin = {
    _id: saId,
    username: 'adnan',
    role: 'superadmin',
    share: 85,
    parentId: null,
    status: 'active',
  };

  const descendants = [
    { _id: fs123Id, username: 'fs123', role: 'user', share: 0, parentId: saId, status: 'active', walletBalance: 4099076.04, credit: 4100000 },
    { _id: akjId, username: 'akj235', role: 'user', share: 0, parentId: saId, status: 'active', walletBalance: 9592394, credit: 10000000 },
  ];

  const txs = [
    { userId: 'adnan', downline: 'fs123', bettor: 'fs123', type: 'COMMISSION_SHARE', amount: 772.37, bettorNet: -923.96, category: 'cricket' },
    { userId: 'adnan', downline: 'akj235', bettor: 'akj235', type: 'COMMISSION_SHARE', amount: -74604.92, bettorNet: 87394, category: 'cricket' },
  ];

  const sheet = await generateFinalSheet(superadmin, txs, false, {
    allUsersInDb: descendants,
    bettorExposureMap: { akj235: 500000 },
  });

  const fsEntry = sheet.redEntries.find((e) => e.accountName === 'fs123');
  const akjEntry = sheet.greenEntries.find((e) => e.accountName === 'akj235');

  assert.equal(fsEntry?.amount, 923.96, 'fs123 should appear on RED side with 923.96');
  assert.equal(akjEntry?.amount, 87394, 'akj235 should appear on GREEN side with 87394');
  assert.equal(sheet.totalGreen, sheet.totalRed, 'Final Sheet Green and Red totals must balance');
});

test('Final Sheet includes direct child bettors of admin and balances Green === Red', async () => {
  const saId = oid();
  const adminId = oid();
  const bettorId = oid();

  const admin = {
    _id: adminId,
    username: 'adm1',
    role: 'admin',
    share: 60,
    parentId: saId,
    status: 'active',
  };

  const descendants = [
    { _id: bettorId, username: 'b1', role: 'user', share: 0, parentId: adminId, status: 'active', walletBalance: 9000, credit: 10000 },
  ];
  const uniqueUsers = [
    { _id: saId, username: 'sa1', role: 'superadmin', share: 85, parentId: null, status: 'active' },
    ...descendants,
  ];

  const txs = [
    { userId: 'adm1', downline: 'b1', bettor: 'b1', type: 'COMMISSION_SHARE', amount: 600, bettorNet: -1000, category: 'cricket' },
  ];

  const sheet = await generateFinalSheet(admin, txs, false, {
    allUsersInDb: descendants,
    uniqueUsersInDb: uniqueUsers,
  });

  const bEntry = sheet.redEntries.find((e) => e.accountName === 'b1');
  assert.equal(bEntry?.amount, 1000, 'Direct bettor b1 should appear on RED side of admin Final Sheet');
  assert.equal(sheet.totalGreen, sheet.totalRed, 'Admin Final Sheet Green and Red totals must balance');
});

test('Final Sheet zeroes out direct bettor with Client (P/L) === 0 (account 100 scenario) and balances cash', async () => {
  const saId = oid();
  const u100Id = oid();

  const superadmin = {
    _id: saId,
    username: 'adnan',
    role: 'superadmin',
    share: 85,
    parentId: null,
    status: 'active',
  };

  const descendants = [
    { _id: u100Id, username: '100', role: 'user', share: 0, parentId: saId, status: 'active', walletBalance: 2500000, credit: 2500000 },
  ];

  // Historical ledger mismatch: betting net -33,355,920.68 vs cash deposit +57,162,720.68
  const txs = [
    { userId: 'adnan', downline: '100', bettor: '100', type: 'COMMISSION_SHARE', amount: 28352532.58, bettorNet: -33355920.68, category: 'cricket' },
    { userId: 'adnan', downline: '100', performedBy: 'adnan', type: 'CASH_DEPOSIT', amount: 57162720.68 },
  ];

  const sheet = await generateFinalSheet(superadmin, txs, false, {
    allUsersInDb: descendants,
    bettorExposureMap: { '100': 0 },
    zeroHouseAccounts: false,
  });

  const entry100Green = sheet.greenEntries.find((e) => e.accountName === '100');
  const entry100Red = sheet.redEntries.find((e) => e.accountName === '100');
  const cashRed = sheet.redEntries.find((e) => e.accountName === 'cash');

  assert.equal(entry100Green?.amount, 0, 'Account 100 must show 0 on Final Sheet when Client (P/L) is 0');
  assert.equal(entry100Red, undefined, 'Account 100 must not appear on RED side when Client (P/L) is 0');
  assert.equal(cashRed?.amount, 33355920.68, 'Cash entry must offset the reconciliation delta');
  assert.equal(sheet.totalGreen, sheet.totalRed, 'Final Sheet totals must stay balanced after zero-PL reconciliation');
});

test('Final Sheet respects active exposure when computing direct bettor Client (P/L)', async () => {
  const saId = oid();
  const uId = oid();

  const superadmin = {
    _id: saId,
    username: 'adnan',
    role: 'superadmin',
    share: 85,
    parentId: null,
    status: 'active',
  };

  // walletBalance (1,500,000) + activeExposure (500,000) - credit (2,000,000) = 0 Client P/L
  const descendants = [
    { _id: uId, username: 'expzero', role: 'user', share: 0, parentId: saId, status: 'active', walletBalance: 1500000, credit: 2000000 },
  ];

  const txs = [
    { userId: 'adnan', downline: 'expzero', bettor: 'expzero', type: 'COMMISSION_SHARE', amount: 8500, bettorNet: -10000, category: 'cricket' },
    { userId: 'adnan', downline: 'expzero', performedBy: 'adnan', type: 'CASH_DEPOSIT', amount: 15000 },
  ];

  const sheet = await generateFinalSheet(superadmin, txs, false, {
    allUsersInDb: descendants,
    bettorExposureMap: { expzero: 500000 },
  });

  const entry = sheet.greenEntries.find((e) => e.accountName === 'expzero');
  assert.equal(entry?.amount, 0, 'Bettor with zero Client (P/L) including active exposure must show 0');
  assert.equal(sheet.totalGreen, sheet.totalRed);
});

test('Date-filtered Final Sheet skips live Client (P/L) zero override', async () => {
  const saId = oid();
  const u100Id = oid();

  const superadmin = {
    _id: saId,
    username: 'adnan',
    role: 'superadmin',
    share: 85,
    parentId: null,
    status: 'active',
  };

  const descendants = [
    { _id: u100Id, username: '100', role: 'user', share: 0, parentId: saId, status: 'active', walletBalance: 2500000, credit: 2500000 },
  ];

  const txs = [
    { userId: 'adnan', downline: '100', bettor: '100', type: 'COMMISSION_SHARE', amount: 8500, bettorNet: -10000, category: 'cricket' },
  ];

  const sheet = await generateFinalSheet(superadmin, txs, false, {
    allUsersInDb: descendants,
    isDateFiltered: true,
  });

  const redEntry = sheet.redEntries.find((e) => e.accountName === '100');
  assert.equal(redEntry?.amount, 10000, 'Date-filtered sheet should preserve transaction-scoped balance');
  assert.equal(sheet.totalGreen, sheet.totalRed);
});

test('Final Sheet reconciles 1.5% platform fee across 4-tier hierarchy with zero wallet drift', async () => {
  const saId = oid();
  const aId = oid();
  const smId = oid();
  const mId = oid();
  const bId = oid();

  const superadmin = { _id: saId, username: 'sa', role: 'superadmin', share: 85, parentId: null, status: 'active' };
  const admin = { _id: aId, username: 'adm', role: 'admin', share: 70, parentId: saId, status: 'active' };
  const supermaster = { _id: smId, username: 'sm', role: 'supermaster', share: 50, parentId: aId, status: 'active' };
  const master = { _id: mId, username: 'mst', role: 'master', share: 20, parentId: smId, status: 'active' };
  const bettor = { _id: bId, username: 'bet1', role: 'user', share: 0, parentId: mId, status: 'active', walletBalance: 9000, credit: 10000 };

  // Bettor lost 1,000 -> 1.5% fee = 15, distributable = 985:
  // mst 20% = 197, sm 30% = 295.50, adm 20% = 197, sa 15% = 147.75, BOOK 15% = 147.75
  const txs = [
    { userId: 'sa', downline: 'PLATFORM', bettor: 'bet1', type: 'PLATFORM_COMMISSION', amount: 15, bettorNet: -1000, category: 'cricket' },
    { userId: 'sa', downline: 'BOOK', bettor: 'bet1', type: 'BOOK_SHARE', amount: 147.75, bettorNet: -1000, category: 'cricket' },
    { userId: 'mst', downline: 'bet1', bettor: 'bet1', type: 'COMMISSION_SHARE', amount: 197, bettorNet: -1000, category: 'cricket' },
    { userId: 'sm', downline: 'mst', bettor: 'bet1', type: 'COMMISSION_SHARE', amount: 295.5, bettorNet: -1000, category: 'cricket' },
    { userId: 'adm', downline: 'sm', bettor: 'bet1', type: 'COMMISSION_SHARE', amount: 197, bettorNet: -1000, category: 'cricket' },
    { userId: 'sa', downline: 'adm', bettor: 'bet1', type: 'COMMISSION_SHARE', amount: 147.75, bettorNet: -1000, category: 'cricket' },
  ];

  const allUsers = [admin, supermaster, master, bettor];
  const saSheet = await generateFinalSheet(superadmin, txs, false, { allUsersInDb: allUsers });
  assert.equal(saSheet.platformFee, 15);
  assert.equal(saSheet.greenEntries.find((e) => e.accountName === 'sa')?.amount, 147.75);
  assert.equal(saSheet.greenEntries.find((e) => e.accountName === 'BOOK')?.amount, 147.75);
  assert.equal(saSheet.greenEntries.find((e) => e.accountName === 'PLATFORM FEE')?.amount, 15);
  // adm owes bettor loss (1000) minus mst+sm+adm shares (197+295.5+197 = 689.5) = 310.50
  assert.equal(saSheet.redEntries.find((e) => e.accountName === 'adm')?.amount, 310.5);
  assert.equal(saSheet.totalGreen, saSheet.totalRed);

  const dailySheet = await generateFinalSheet(superadmin, txs, true, { allUsersInDb: allUsers });
  assert.equal(dailySheet.greenEntries.find((e) => e.accountName === 'mst')?.amount, 197);
  assert.equal(dailySheet.greenEntries.find((e) => e.accountName === 'sm')?.amount, 295.5);
  assert.equal(dailySheet.greenEntries.find((e) => e.accountName === 'adm')?.amount, 197);
  // Daily report collapses BOOK into SA: 147.75 + 147.75 = 295.50
  assert.equal(dailySheet.greenEntries.find((e) => e.accountName === 'sa')?.amount, 295.5);
  assert.equal(dailySheet.totalGreen, dailySheet.totalRed);
});

test('Final Sheet computes platformFee per losing bet even when aggregate bettor net is zero', async () => {
  const saId = oid();
  const bId = oid();
  const superadmin = { _id: saId, username: 'sa', role: 'superadmin', share: 85, parentId: null, status: 'active' };
  const bettor = { _id: bId, username: 'bzero', role: 'user', share: 0, parentId: saId, status: 'active', walletBalance: 10000, credit: 10000 };

  // Match A: bettor wins 950 net (no fee). Match B: bettor loses 950 (1.5% fee = 14.25).
  const txs = [
    { userId: 'sa', downline: 'bzero', bettor: 'bzero', type: 'COMMISSION_SHARE', amount: -807.5, bettorNet: 950, category: 'cricket' },
    { userId: 'sa', downline: 'bzero', bettor: 'bzero', type: 'COMMISSION_SHARE', amount: 795.39, bettorNet: -950, category: 'cricket' },
    { userId: 'sa', downline: 'PLATFORM', bettor: 'bzero', type: 'PLATFORM_COMMISSION', amount: 14.25, bettorNet: -950, category: 'cricket' },
  ];

  const sheet = await generateFinalSheet(superadmin, txs, false, { allUsersInDb: [bettor], isDateFiltered: true });
  assert.equal(sheet.platformFee, 14.25, 'Platform fee must reflect Match B even though aggregate net is 0');
  assert.equal(sheet.totalGreen, sheet.totalRed);
});

test('Final Sheet includes S-button SETTLEMENT transactions and nets balance to zero', async () => {
  const saId = oid();
  const admId = oid();
  const bId = oid();
  const superadmin = { _id: saId, username: 'sa', role: 'superadmin', share: 85, parentId: null, status: 'active' };
  const admin = { _id: admId, username: 'adm', role: 'admin', share: 70, parentId: saId, status: 'active', walletBalance: 5000, credit: 0 };
  const bettor = { _id: bId, username: 'b1', role: 'user', share: 0, parentId: admId, status: 'active', walletBalance: 10950, credit: 10000 };

  // Bettor wins 1000 -> house loses 1000 -> adm downline GREEN = 300 (sa 150 + BOOK 150)
  // S-button settles +300 for adm -> must clear adm to 0 and move 300 to cash
  const txs = [
    { userId: 'adm', downline: 'b1', bettor: 'b1', type: 'COMMISSION_SHARE', amount: -700, bettorNet: 1000, category: 'cricket' },
    { userId: 'sa', downline: 'adm', bettor: 'b1', type: 'COMMISSION_SHARE', amount: -150, bettorNet: 1000, category: 'cricket' },
    { userId: 'sa', downline: 'BOOK', bettor: 'b1', type: 'BOOK_SHARE', amount: -150, bettorNet: 1000, category: 'cricket' },
    { userId: 'sa', downline: 'adm', type: 'SETTLEMENT', amount: 300, category: 'share_settlement', performedBy: 'sa' },
  ];

  const sheet = await generateFinalSheet(superadmin, txs, false, { allUsersInDb: [admin, bettor] });
  const admGreen = sheet.greenEntries.find((e) => e.accountName === 'adm');
  const admRed = sheet.redEntries.find((e) => e.accountName === 'adm');
  assert.equal(admGreen?.amount, 0, 'S-button settlement must clear adm balance to 0');
  assert.equal(admRed, undefined, 'adm must not remain on RED side after full settlement');
  assert.equal(sheet.greenEntries.find((e) => e.accountName === 'cash')?.amount, 300);
  assert.equal(sheet.totalGreen, sheet.totalRed);
});

test('adnan full Final Sheet zeroes adnan and BOOK against cash while preserving all other accounts and balance', async () => {
  const saId = oid();
  const u12Id = oid();
  const uAkjId = oid();
  const adnan = { _id: saId, username: 'adnan', role: 'superadmin', share: 85, parentId: null, status: 'active' };
  const u12 = { _id: u12Id, username: '12', role: 'user', share: 0, parentId: saId, status: 'active', walletBalance: 2407885.64, credit: 0 };
  const akj = { _id: uAkjId, username: 'akj235', role: 'user', share: 0, parentId: saId, status: 'active', walletBalance: 10087394, credit: 10000000 };

  const txs = [
    { userId: 'adnan', downline: '12', bettor: '12', type: 'COMMISSION_SHARE', amount: -8500, bettorNet: 10000, category: 'cricket' },
    { userId: 'adnan', downline: 'akj235', bettor: 'akj235', type: 'COMMISSION_SHARE', amount: 8372.5, bettorNet: -10000, category: 'cricket' },
  ];

  const sheet = await generateFinalSheet(adnan, txs, false, { allUsersInDb: [u12, akj] });
  const adnanRow = sheet.greenEntries.find((e) => e.accountName === 'adnan');
  const bookRow = sheet.greenEntries.find((e) => e.accountName === 'BOOK');
  assert.equal(adnanRow?.amount, 0, 'adnan balance must be 0 on full Final Sheet');
  assert.equal(bookRow?.amount, 0, 'BOOK balance must be 0 on full Final Sheet');
  assert.equal(sheet.greenEntries.find((e) => e.accountName === '12')?.amount, 10000, 'Other accounts stay intact');
  assert.equal(sheet.redEntries.find((e) => e.accountName === 'akj235')?.amount, 10000, 'Other accounts stay intact');
  assert.equal(sheet.totalGreen, sheet.totalRed, 'Double-entry totals must stay balanced');
  assert.equal(sheet.netAmount, 0);
});
