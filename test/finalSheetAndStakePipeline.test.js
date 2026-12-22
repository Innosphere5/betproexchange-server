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
