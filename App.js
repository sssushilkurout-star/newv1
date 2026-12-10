/*
 * NearKart — "Your neighbourhood, your marketplace."
 * Single-file Expo / React Native app (Supabase backend, RPC based, RLS safe)
 *
 * INSTALL (once):
 *   npx expo install @react-native-async-storage/async-storage expo-location expo-image-picker expo-image-manipulator
 *   npx expo install expo-crypto expo-linking expo-notifications expo-device expo-print expo-sharing expo-splash-screen
 *   (expo-image-picker is needed for shop photo, product photo and QR upload)
 *   (expo-crypto + expo-linking are needed for Forgot Password, expo-notifications + expo-device for push)
 *
 * NEW IN THIS VERSION
 *  - Custom splash screen removed (set the native splash image in app.json).
 *  - Language selection is available ONLY inside Profile (no language screen at app launch).
 *  - Seller can upload SHOP PROFILE PHOTO from gallery (More -> tap the photo, or Manage Your Shop)
 *  - Seller can upload PRODUCT PHOTO from gallery (photo link field removed). Buyers see the photo.
 *  - A seller can sell MANY categories in one shop. Categories are saved in shops.category as a comma-separated list.
 *    Buyer Categories / filters / shop cards show the shop under every category it sells.
 *  - Every page under Profile / More is now a real, colourful page (no more "Coming soon").
 *  - Buyer NOTIFICATIONS: order updates, shop offers, new products, "rate your order" feedback.
 *  - Seller NOTIFICATIONS: new orders, low stock, vibration alert.
 *  - Feedback / reviews: buyer rates a delivered order (1-5 stars + comment). Shop rating updates automatically.
 *  - Customer Support page: email + phone.
 *  - Khata (pay later): shop side Khata Management and buyer side My Khata pages.
 *    The Khata database function names / parameter names are all kept in ONE place: the KHATA block below.
 *
 * ======================================================================
 * RUN THIS SQL ONCE in the Supabase SQL editor (new functions only, nothing is deleted).
 * (The payment / seller-profile SQL from the previous version stays the same.)
 * ======================================================================
 *
 * alter table shops add column if not exists photo_url text;
 *
 * create or replace function update_my_shop_photo(p_shop_id text, p_photo_url text) returns json
 * language plpgsql security definer set search_path = public as $$
 * begin
 *   update shops set photo_url = nullif(trim(p_photo_url), '') where id = p_shop_id and owner_id = auth.uid();
 *   if not found then raise exception 'You are not allowed to change this shop'; end if;
 *   return json_build_object('photo_url', p_photo_url);
 * end; $$;
 *
 * create or replace function update_my_shop_categories(p_shop_id text, p_category text) returns json
 * language plpgsql security definer set search_path = public as $$
 * begin
 *   if p_category is null or length(trim(p_category)) = 0 then raise exception 'Select at least one category'; end if;
 *   update shops set category = trim(p_category) where id = p_shop_id and owner_id = auth.uid();
 *   if not found then raise exception 'You are not allowed to change this shop'; end if;
 *   return json_build_object('category', p_category);
 * end; $$;
 *
 * create table if not exists shop_reviews (
 *   id uuid primary key default gen_random_uuid(),
 *   shop_id uuid not null, order_id uuid not null unique, user_id uuid not null,
 *   rating int not null check (rating between 1 and 5), comment text, customer_name text,
 *   created_at timestamptz not null default now());
 * alter table shop_reviews enable row level security;
 *
 * create or replace function submit_review(p_order uuid, p_rating int, p_comment text) returns json
 * language plpgsql security definer set search_path = public as $$
 * declare v_shop uuid; v_name text; v_status text;
 * begin
 *   if auth.uid() is null then raise exception 'Not authenticated'; end if;
 *   if p_rating is null or p_rating < 1 or p_rating > 5 then raise exception 'Rating must be 1 to 5'; end if;
 *   select shop_id, customer_name, status into v_shop, v_name, v_status from orders where id = p_order and user_id = auth.uid();
 *   if v_shop is null then raise exception 'Order not found'; end if;
 *   if v_status <> 'delivered' then raise exception 'You can review only delivered orders'; end if;
 *   insert into shop_reviews (shop_id, order_id, user_id, rating, comment, customer_name)
 *   values (v_shop, p_order, auth.uid(), p_rating, nullif(trim(p_comment), ''), v_name);
 *   update shops s set
 *     rating = (select round(avg(rating)::numeric, 1) from shop_reviews where shop_id = v_shop),
 *     rating_count = (select count(*) from shop_reviews where shop_id = v_shop)
 *   where s.id = v_shop;
 *   return json_build_object('ok', true);
 * end; $$;
 *
 * create or replace function get_shop_reviews(p_shop_id uuid) returns json
 * language sql security definer set search_path = public as $$
 *   select coalesce((select json_agg(r) from (
 *     select order_id, rating, comment, customer_name, created_at from shop_reviews
 *     where shop_id = p_shop_id order by created_at desc limit 50) r), '[]'::json);
 * $$;
 *
 * create or replace function get_my_reviews() returns json
 * language sql security definer set search_path = public as $$
 *   select coalesce((select json_agg(r) from (
 *     select order_id, rating, comment from shop_reviews where user_id = auth.uid()) r), '[]'::json);
 * $$;
 *
 * grant execute on function update_my_shop_photo(text, text) to authenticated;
 * grant execute on function update_my_shop_categories(text, text) to authenticated;
 * grant execute on function submit_review(uuid, int, text) to authenticated;
 * grant execute on function get_shop_reviews(uuid) to anon, authenticated;
 * grant execute on function get_my_reviews() to authenticated;
 *
 * NOTE: if your shops.category column has a CHECK constraint with a single allowed value, remove it
 * (the app stores a comma-separated list of Admin-managed category names).
 * NOTE: photos are stored as small compressed data: images inside the database text columns
 * (shops.photo_url, products.image_url, shops.qr_url). For a big production launch move them to Supabase Storage.
 */
import React, { useEffect, useState, useCallback, useRef } from 'react';
import { T } from './theme';
import {
  Animated, View, Text as NativeText, TextInput as RNTextInput, ScrollView, TouchableOpacity, StyleSheet,
  StatusBar, RefreshControl, Modal, Alert as NativeAlert, Vibration, Image, AppState,
  Linking, Share, Switch, KeyboardAvoidingView, Platform, useWindowDimensions,
} from 'react-native';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';

// Keep typography visually consistent across Android devices with different
// system font-size settings. Layouts remain responsive to each screen width.
NativeText.defaultProps = { ...(NativeText.defaultProps || {}), allowFontScaling: false, maxFontSizeMultiplier: 1 };
RNTextInput.defaultProps = { ...(RNTextInput.defaultProps || {}), allowFontScaling: false, maxFontSizeMultiplier: 1 };
let APP_DIALOG_HANDLER = null;
const Alert = {
  alert: (...args) => {
    if (APP_DIALOG_HANDLER) APP_DIALOG_HANDLER(...args);
    else NativeAlert.alert(...args);
  },
};

import * as Print from 'expo-print';
import * as Sharing from 'expo-sharing';
import * as SplashScreen from 'expo-splash-screen';


// Keep the native blue launch screen visible until the app is ready.
SplashScreen.preventAutoHideAsync().catch(() => {});

function invoiceHtml(o, shopLabel) {
  const items = Array.isArray(o && o.order_items) ? o.order_items : [];
  const subtotal = items.reduce((sum, item) => sum + Number(item.price || 0) * Number(item.qty || 0), 0);
  const delivery = o && o.pickup ? 0 : Number(o && (o.delivery_fee ?? o.deliveryFee) != null ? (o.delivery_fee ?? o.deliveryFee) : Math.max(0, Number(o && o.total || 0) - subtotal));
  const safe = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const rows = items.map((item) => '<tr><td>' + safe(item.name) + (item.variant_snapshot && item.variant_snapshot.label ? '<br><small>' + safe(item.variant_snapshot.label) + '</small>' : '') + '</td><td>' + safe(qtyLabel(Number(item.qty), item.unit)) + '</td><td>' + safe(money(item.price)) + '</td><td>' + safe(money(Number(item.price || 0) * Number(item.qty || 0))) + '</td></tr>').join('');
  return '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{font-family:Arial,sans-serif;color:#172b4d;padding:24px}h1{margin:0;color:#087f70}small,.muted{color:#64748b}.top{border-bottom:2px solid #087f70;padding-bottom:14px;margin-bottom:18px}.row{display:flex;justify-content:space-between;gap:12px;margin:7px 0}table{width:100%;border-collapse:collapse;margin-top:18px}th,td{text-align:left;padding:9px 5px;border-bottom:1px solid #e2e8f0;font-size:12px}th{background:#f1f5f9}.total{font-size:20px;font-weight:bold;color:#087f70;border-top:2px solid #087f70;padding-top:12px;margin-top:12px}</style></head><body><div class="top"><h1>NearKart</h1><div class="muted">Order Invoice</div><h2>' + safe(shopLabel || (o && o.shops && o.shops.name) || 'Local Shop') + '</h2></div><div class="row"><b>Order ID</b><span>' + safe(orderNo(o)) + '</span></div><div class="row"><b>Date</b><span>' + safe(when(o && o.created_at)) + '</span></div><div class="row"><b>Customer</b><span>' + safe(o && o.customer_name) + '</span></div><div class="row"><b>Phone</b><span>' + safe(o && (o.phone || o.customer_phone)) + '</span></div><div class="row"><b>Fulfilment</b><span>' + (o && o.pickup ? 'Pickup from shop' : 'Home delivery') + '</span></div><div class="row"><b>Address</b><span>' + safe(o && o.address) + '</span></div><table><thead><tr><th>Product</th><th>Qty</th><th>Price</th><th>Amount</th></tr></thead><tbody>' + rows + '</tbody></table><div class="row"><span>Subtotal</span><b>' + safe(money(subtotal)) + '</b></div><div class="row"><span>Delivery charge</span><b>' + safe(money(delivery)) + '</b></div><div class="row total"><span>Total</span><span>' + safe(money(o && o.total)) + '</span></div><p class="muted">Payment: ' + safe(o && (o.pay === 'upi' ? 'UPI' : o.pay === 'khata' ? 'Khata' : 'Cash on Delivery')) + '</p><p class="muted">Thank you for shopping local with NearKart.</p></body></html>';
}
async function printOrderInvoice(o, shopLabel) {
  try { await Print.printAsync({ html: invoiceHtml(o, shopLabel) }); }
  catch (e) { Alert.alert('Invoice', trs('PDF print nahi ho paaya:') + ' ' + (e && e.message ? e.message : 'Please try again.')); }
}
async function shareOrderInvoice(o, shopLabel) {
  try {
    const file = await Print.printToFileAsync({ html: invoiceHtml(o, shopLabel) });
    if (!file || !file.uri) throw new Error('PDF file create nahi hui.');
    const available = await Sharing.isAvailableAsync();
    if (!available) throw new Error('PDF sharing is not available on this device.');
    await Sharing.shareAsync(file.uri, { mimeType: 'application/pdf', dialogTitle: 'Share NearKart invoice' });
  } catch (e) { Alert.alert('Invoice', 'PDF share nahi ho paaya: ' + (e && e.message ? e.message : 'Please try again.')); }
}

// ======================================================================
// CONFIG  (Supabase project URL and public publishable key)
// ======================================================================
const URL_ = 'https://mfdiicegsgbcbvyeuxgi.supabase.co';
const KEY = 'sb_publishable_I_ypFDUGPQdtct0U5FMhAQ_02rIepBx';
const PAGE = 20;        // buyer orders page size
const SPAGE = 20;       // seller orders page size
const SUPPORT_EMAIL = 'ssupportnearkert@gmail.com';
const SUPPORT_PHONE = '8144937920';

const BLUE = '#20c5df', DARK = '#08295b', INK = '#f3f7ff', MUTE = '#b9cbe0';
const BG = '#07172f', SURFACE = '#122b4d', LINE = '#294768', GREEN = '#00c99a', RED = '#ff647c', LIME = '#8be0c0', ORANGE = '#ff9b52';
const PURPLE = '#9277ff', TEAL = '#19c9c3', PINK = '#f178b8', AMBER = '#f0ad4e', GOLD = '#ffd166';

// ----------------------------------------------------------------------
// KHATA database functions: the function names are the ones that exist in Supabase.
// The PARAMETER NAMES below follow the app's p_* naming. If your SQL uses a different parameter
// name, change it here (this is the only place that has to be edited).
//   khata_my_status(p_shop_id)                  -> { status, balance }              (already used by KhataApply)
//   khata_apply(p_shop_id, p_name, p_phone)                                         (already used by KhataApply)
//   khata_shop_accounts(p_shop_id)              -> list of { account_id, customer_name, customer_phone, status, balance, credit_limit }
//   khata_decide(p_account_id, p_approve)       -> approve / reject a customer
//   khata_set_credit_limit(p_account_id, p_limit)
//   khata_record_payment(p_account_id, p_amount, p_note)
//   khata_ledger(p_account_id)                  -> list of { kind: 'order' | 'payment', ref, amount, at, note }
//   khata_my_accounts()                         -> list of { account_id, shop_id, shop_name, status, balance, credit_limit }
// ----------------------------------------------------------------------
const KHATA = {
  shopAccounts: (shopId) => ['khata_shop_accounts', { p_shop_id: shopId }],
  decide: (accId, ok) => ['khata_decide', { p_account: accId, p_approve: ok }],
  setLimit: (accId, v) => ['khata_set_credit_limit', { p_account: accId, p_limit: v }],
  record: (accId, v, note) => ['khata_record_payment', { p_account: accId, p_amount: v, p_note: note || null }],
  ledger: (accId) => ['khata_ledger', { p_account: accId }],
  myAccounts: () => ['khata_my_accounts', {}],
  setReminder: (accId, dueAt, note) => ['khata_set_reminder', { p_account: accId, p_due_at: dueAt, p_note: note || null }],
};

let CATS = [];
let SHOP_CATS = [];
let PROD_CATS = [];
let CATEGORY_UNIT_MAP = {};

// Category-specific seller units. Keep common units as a safe fallback for newly added Admin categories.
const DEFAULT_UNITS = ['piece', 'pack', 'box', 'set'];
const CATEGORY_UNITS = {
  'Grocery': ['kg', 'gram', 'litre', 'ml', 'piece', 'pack', 'dozen'],
  'Fruits & Vegetables': ['kg', 'gram', 'piece', 'bunch', 'dozen', 'crate'],
  'Dairy & Milk': ['litre', 'ml', 'kg', 'gram', 'piece', 'pack'],
  'Bakery': ['piece', 'kg', 'gram', 'pack', 'box', 'dozen'],
  'Tea & Coffee': ['gram', 'kg', 'ml', 'litre', 'pack', 'box'],
  'Sweets & Snacks': ['piece', 'kg', 'gram', 'pack', 'box', 'dozen'],
  'Meat & Fish': ['kg', 'gram', 'piece', 'pack'],
  'Restaurant & Food': ['plate', 'piece', 'pack', 'box', 'litre'],
  'Clothing': ['piece', 'pair', 'set', 'meter', 'size'],
  'Footwear': ['pair', 'piece', 'size', 'set'],
  'Mobile & Accessories': ['piece', 'set', 'box'],
  'Electronics & Appliances': ['piece', 'set', 'box'],
  'Medical & Pharmacy': ['piece', 'strip', 'bottle', 'pack', 'ml', 'gram'],
  'Cosmetics & Beauty': ['piece', 'ml', 'gram', 'bottle', 'pack', 'set'],
  'Stationery & Book': ['piece', 'pack', 'box', 'set', 'dozen'],
  'Hardware': ['piece', 'box', 'packet', 'meter', 'feet', 'kg'],
  'Electrical': ['piece', 'meter', 'coil', 'box', 'set'],
  'Furniture & Home': ['piece', 'set', 'pair', 'box'],
  'Jewellery': ['piece', 'pair', 'set', 'gram'],
  'Gift & Toys': ['piece', 'set', 'pack', 'box'],
  'Home & Kitchen': ['piece', 'set', 'pack', 'box', 'litre', 'ml'],
  'Sports & Fitness': ['piece', 'pair', 'set', 'pack'],
  'Agriculture & Seeds': ['kg', 'gram', 'quintal', 'bag', 'pack', 'litre'],
  'Flowers & Puja': ['piece', 'bunch', 'pack', 'box', 'kg'],
  'General/Multi-category': ['piece', 'kg', 'gram', 'litre', 'ml', 'pack', 'box', 'set'],
};
const unitsForCategory = (category) => {
  const raw = String(category || '').trim().toLowerCase();
  const normalized = normalizeCategoryName(category);
  const configured = CATEGORY_UNIT_MAP[normalized] || CATEGORY_UNIT_MAP[String(normalized).toLowerCase()];
  if (Array.isArray(configured) && configured.length) return configured;
  const aliases = {
    sabzi: CATEGORY_UNITS['Fruits & Vegetables'],
    dairy: CATEGORY_UNITS['Dairy & Milk'],
    electronics: CATEGORY_UNITS['Mobile & Accessories'],
    beauty: CATEGORY_UNITS['Cosmetics & Beauty'],
    home: CATEGORY_UNITS['Home & Kitchen'],
    dryfruits: CATEGORY_UNITS.Grocery,
    masale: CATEGORY_UNITS.Grocery,
    'chicken-fish': CATEGORY_UNITS['Meat & Fish'],
  };
  return CATEGORY_UNITS[normalized] || aliases[String(normalized).toLowerCase()] ||
    (raw.includes('fruit') || raw.includes('vegetable') ? CATEGORY_UNITS['Fruits & Vegetables'] :
    raw.includes('dairy') || raw.includes('milk') ? CATEGORY_UNITS['Dairy & Milk'] :
    raw.includes('mobile') || raw.includes('electronic') ? CATEGORY_UNITS['Mobile & Accessories'] :
    raw.includes('cloth') || raw.includes('apparel') ? CATEGORY_UNITS.Clothing :
    raw.includes('footwear') || raw.includes('shoe') ? CATEGORY_UNITS.Footwear :
    raw.includes('meat') || raw.includes('fish') || raw.includes('chicken') ? CATEGORY_UNITS['Meat & Fish'] :
    raw.includes('bakery') ? CATEGORY_UNITS.Bakery :
    raw.includes('pharmacy') || raw.includes('medical') ? CATEGORY_UNITS['Medical & Pharmacy'] :
    raw.includes('hardware') ? CATEGORY_UNITS.Hardware :
    raw.includes('stationery') || raw.includes('book') ? CATEGORY_UNITS['Stationery & Book'] :
    raw.includes('grocery') || raw.includes('kirana') || raw.includes('atta') || raw.includes('rice') ? CATEGORY_UNITS.Grocery : DEFAULT_UNITS);
};
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

// a shop can sell many categories: they are stored as a comma-separated list
const shopCats = (x) => Array.from(new Set(String((x && x.category) || '').split(',').map((c) => normalizeCategoryName(c)).filter(Boolean)));
const catLabel = (x) => shopCats(x).filter((c) => SHOP_CATS.includes(c)).join(', ');

// ---------- order status: UI keys <-> database values ----------
const DB2UI = { out_for_delivery: 'on_the_way', ready_for_pickup: 'ready' };
const UI2DB = { on_the_way: 'out_for_delivery', ready: 'ready_for_pickup' };
const stUI = (x) => DB2UI[x] || x;
const stDB = (x) => UI2DB[x] || x;
const FLOW_D = ['new', 'accepted', 'preparing', 'on_the_way', 'delivered'];
const FLOW_P = ['new', 'accepted', 'preparing', 'ready', 'delivered'];
const flowOf = (o) => (o && o.pickup ? FLOW_P : FLOW_D);
const ALL_ST = ['new', 'accepted', 'preparing', 'on_the_way', 'ready', 'delivered', 'cancelled'];
const STATUS = { new: 'New', accepted: 'Accepted', preparing: 'Preparing', ready: 'Ready',
  on_the_way: 'Out for delivery', delivered: 'Delivered', cancelled: 'Cancelled' };
const SHORT = { new: 'New', accepted: 'Accepted', preparing: 'Preparing', ready: 'Ready',
  on_the_way: 'Out for Delivery', delivered: 'Delivered' };
const STEPS = {
  new: ['Order Placed', 'Your order has been placed'],
  accepted: ['Order Accepted', 'The shop accepted your order'],
  preparing: ['Preparing', 'Seller is preparing your order'],
  ready: ['Ready', 'Your order will be ready soon'],
  on_the_way: ['Out for Delivery', 'Your order is on the way'],
  delivered: ['Delivered', 'Your order will be delivered'],
};

// ======================================================================
// OPTIONAL NATIVE MODULES
// ======================================================================
let AS = null;
try { AS = require('@react-native-async-storage/async-storage'); AS = AS.default || AS; } catch (e) { AS = null; }
let SS = null;
try { SS = require('expo-secure-store'); SS = SS.default || SS; } catch (e) { SS = null; }
let Loc = null;
try { Loc = require('expo-location'); } catch (e) { Loc = null; }
let Pick = null;
try { Pick = require('expo-image-picker'); } catch (e) { Pick = null; }
const ImagePicker = Pick;
let SpeechRecognitionModule = null;
try { SpeechRecognitionModule = require('expo-speech-recognition').ExpoSpeechRecognitionModule; } catch (e) { SpeechRecognitionModule = null; }
let activeSpeechStop = null;
let ImgManip = null;
try { ImgManip = require('expo-image-manipulator'); } catch (e) { ImgManip = null; }
let ExLink = null;
try { ExLink = require('expo-linking'); } catch (e) { ExLink = null; }

let Cry = null;
try { Cry = require('expo-crypto'); } catch (e) { Cry = null; }
let Notif = null;
try { Notif = require('expo-notifications'); } catch (e) { Notif = null; }

let Dev = null;
try { Dev = require('expo-device'); } catch (e) { Dev = null; }
const store = {
  get: async (k) => { try { return AS ? await AS.getItem(k) : null; } catch (e) { return null; } },
  set: async (k, v) => { try { if (AS) await AS.setItem(k, v); } catch (e) {} },
  del: async (k) => { try { if (AS) await AS.removeItem(k); } catch (e) {} },
};
const sessionStore = {
  get: async () => {
    try {
      if (SS && SS.getItemAsync) {
        const secureValue = await SS.getItemAsync('nearkart_session_v1');
        if (secureValue) return secureValue;
        const legacyValue = AS ? await AS.getItem('session') : null;
        if (legacyValue) {
          await SS.setItemAsync('nearkart_session_v1', legacyValue);
          await AS.removeItem('session');
          return legacyValue;
        }
      }
      return AS ? await AS.getItem('session') : null;
    } catch (e) { return null; }
  },
  set: async (value) => {
    try {
      if (SS && SS.setItemAsync) {
        await SS.setItemAsync('nearkart_session_v1', value);
        if (AS) await AS.removeItem('session');
      } else if (AS) await AS.setItem('session', value);
    } catch (e) {}
  },
  del: async () => {
    try { if (SS && SS.deleteItemAsync) await SS.deleteItemAsync('nearkart_session_v1'); } catch (e) {}
    try { if (AS) await AS.removeItem('session'); } catch (e) {}
  },
};
const PREF = { vib: true };

// Standard Open Location Code integer encoding (10 significant digits).
function plusCode(lat, lng) {
  const OLC = '23456789CFGHJMPQRVWX';
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return '';
  let la = Math.round((Math.min(Math.max(lat, -90), 90) + 90) * 25000000);
  let lo = Math.round((((lng + 180) % 360 + 360) % 360) * 8192000);
  la = Math.min(Math.floor(la / 3125), 1439999);
  lo = Math.floor(lo / 1024);
  let c = '';
  const laD = [];
  const loD = [];
  for (let i = 0; i < 5; i++) {
    laD.unshift(la % 20);
    la = Math.floor(la / 20);
  }
  for (let i = 0; i < 5; i++) {
    loD.unshift(lo % 20);
    lo = Math.floor(lo / 20);
  }
  for (let i = 0; i < 5; i++) c += OLC[laD[i]] + OLC[loD[i]];
  return c.slice(0, 8) + '+' + c.slice(8);
}

// Collect GPS readings and keep the most accurate recent reading.
async function getBestPosition(maxMs = 15000, goodM = 30) {
  return new Promise(async (resolve, reject) => {
    let best = null;
    let sub = null;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (sub) sub.remove();
      best ? resolve(best) : reject(new Error("We couldn't detect your location. Move to an open area, make sure GPS is enabled, and try again."));
    };
    const timer = setTimeout(finish, maxMs);
    try {
      sub = await Loc.watchPositionAsync(
        { accuracy: Loc.Accuracy.BestForNavigation, timeInterval: 1000, distanceInterval: 0 },
        (p) => {
          const acc = Number(p && p.coords && p.coords.accuracy);
          if (!Number.isFinite(acc)) return;
          if (!best || acc < Number(best.coords.accuracy)) best = p;
          if (acc <= goodM) {
            clearTimeout(timer);
            finish();
          }
        }
      );
      if (done && sub) sub.remove();
    } catch (e) {
      clearTimeout(timer);
      done = true;
      reject(e);
    }
  });
}

const badLocationPart = (value) => {
  const p = String(value || '').trim();
  return !p || /^unnamed road$/i.test(p) || /^[0-9A-Z]{4,8}\+[0-9A-Z]{2,}$/i.test(p);
};

// Accurate current location: best available GPS + cleaned reverse-geocoded address + Plus Code.
async function detectArea(opt) {
  const maxAccuracy = Number(opt && opt.maxAccuracy) || 50;
  if (!Loc) throw new Error('Location is not available. Install expo-location.');
  let on = true;
  try { on = await Loc.hasServicesEnabledAsync(); } catch (e) { on = true; }
  if (!on) throw new Error('Please turn on GPS / Location services');
  const perm = await Loc.requestForegroundPermissionsAsync();
  if (perm.status !== 'granted') throw new Error('Location permission was not given');

  const pos = await getBestPosition(15000, 30);
  const accuracy = Number(pos.coords.accuracy);
  if (!Number.isFinite(accuracy)) throw new Error('GPS accuracy nahi mili. Dobara try karo.');
  if (pos.mocked === true) throw new Error('Mock/fake location allowed nahi hai.');
  if (accuracy > maxAccuracy) {
    throw new Error('GPS accuracy abhi ' + Math.round(accuracy) + ' m hai. Khule me jaakar dobara try karo.');
  }

  const lat = pos.coords.latitude;
  const lng = pos.coords.longitude;
  let g = [];
  try {
    g = await Loc.reverseGeocodeAsync({ latitude: lat, longitude: lng });
  } catch (e) {
    if (__DEV__) console.log('NEARKART GEOCODE ERROR:', e);
  }
  if (__DEV__) console.log('NEARKART GPS + RAW ADDRESS:', { lat, lng, accuracy, addresses: g });

  const clean = (value) => String(value || '').trim();
  const candidates = Array.isArray(g) ? g : [];
  const a = candidates.find((x) => x && (clean(x.district) || clean(x.city) || clean(x.subregion)))
    || candidates[0] || {};
  const city = clean(a.city || a.subregion);
  const locality = clean(a.district || a.subregion || a.city || a.region) || 'Current location';
  const area = city && locality !== city ? locality + ', ' + city : locality;

  const code = plusCode(lat, lng);
  const seen = {};
  const parts = [code, a.district, city, a.name, a.street, a.region, a.postalCode]
    .map(clean)
    .filter((p) => !badLocationPart(p))
    .filter((p) => {
      const key = p.toLowerCase();
      if (seen[key]) return false;
      seen[key] = true;
      return true;
    });
  return {
    area,
    full: parts.join(', '),
    pincode: clean(a.postalCode).replace(/\D/g, '').slice(0, 6),
    lat,
    lng,
    accuracy,
    plus_code: code,
    plus_short: code ? code.slice(4, 8) + '+' + code.slice(8, 10) : '',
    captured_at: new Date().toISOString(),
  };
}

// All user-selected photos are converted to JPEG and compressed below 100 KB
// before they are saved in NearKart (shop, product and QR images).
const MAX_PHOTO_BYTES = 100 * 1024;
function base64Bytes(value) {
  const b = String(value || '');
  const padding = b.endsWith('==') ? 2 : b.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b.length * 3) / 4) - padding);
}
async function compressPhotoUnder100KB(uri, originalWidth, originalHeight) {
  if (!ImgManip || !ImgManip.manipulateAsync) {
    throw new Error('Photo compression is unavailable. Install expo-image-manipulator and rebuild the app.');
  }
  const sourceWidth = Number(originalWidth) || 1600;
  const sourceHeight = Number(originalHeight) || sourceWidth;
  const landscape = sourceWidth >= sourceHeight;
  const startSide = Math.min(Math.max(Math.max(sourceWidth, sourceHeight), 320), 1600);
  const qualities = [0.78, 0.70, 0.62, 0.54, 0.46, 0.40, 0.35, 0.30];
  for (let i = 0; i < qualities.length; i += 1) {
    const side = Math.max(320, Math.round(startSide * Math.pow(0.82, i)));
    const resize = landscape
      ? { width: Math.round(side * (sourceWidth / Math.max(sourceWidth, sourceHeight))) }
      : { height: Math.round(side * (sourceHeight / Math.max(sourceWidth, sourceHeight))) };
    const result = await ImgManip.manipulateAsync(
      uri,
      [{ resize }],
      { compress: qualities[i], format: ImgManip.SaveFormat ? ImgManip.SaveFormat.JPEG : 'jpeg', base64: true }
    );
    if (result && result.base64 && base64Bytes(result.base64) < MAX_PHOTO_BYTES) {
      return 'data:image/jpeg;base64,' + result.base64;
    }
  }
  throw new Error('Photo could not be reduced below 100 KB. Please choose another photo.');
}

// Pick an image from the phone gallery
// Returns a compressed data URI (photo binary is always below 100 KB) or null when cancelled.
async function pickImage(opt) {
  const o = opt || {};
  if (!Pick) throw new Error('Image upload is not available. Install expo-image-picker.');
  const perm = await Pick.requestMediaLibraryPermissionsAsync();
  if (!perm || perm.granted === false) throw new Error('Photo permission was not given');
  const r = await Pick.launchImageLibraryAsync({
    mediaTypes: Pick.MediaTypeOptions ? Pick.MediaTypeOptions.Images : ['images'],
    allowsEditing: true,
    ...(o.aspect ? { aspect: o.aspect } : {}),
    quality: 1,
    base64: false,
  });
  if (!r || r.canceled || r.cancelled) return null;
  const asset = r.assets && r.assets[0];
  if (!asset || !asset.uri) throw new Error('Could not read the image. Please try another photo.');
  return compressPhotoUnder100KB(asset.uri, asset.width, asset.height);
}

// Take a photo using the camera, then apply the same strict 100 KB compression.
async function takeImage(opt) {
  const o = opt || {};
  if (!Pick) throw new Error('Image upload is not available. Install expo-image-picker.');
  const perm = await Pick.requestCameraPermissionsAsync();
  if (!perm || perm.granted === false) throw new Error('Camera permission was not given');
  const r = await Pick.launchCameraAsync({
    mediaTypes: Pick.MediaTypeOptions ? Pick.MediaTypeOptions.Images : ['images'],
    allowsEditing: true,
    ...(o.aspect ? { aspect: o.aspect } : {}),
    quality: 1,
    base64: false,
  });
  if (!r || r.canceled || r.cancelled) return null;
  const asset = r.assets && r.assets[0];
  if (!asset || !asset.uri) throw new Error('Could not read the photo. Please try again.');
  return compressPhotoUnder100KB(asset.uri, asset.width, asset.height);
}


// Show Camera or Gallery options
function choosePhoto(opt) {
  return new Promise((resolve, reject) => {
    Alert.alert(
      'Choose Photo',
      trs('Camera se photo lo ya Gallery se upload karo.'),
      [
        {
          text: 'Camera',
          onPress: async () => {
            try {
              resolve(await takeImage(opt));
            } catch (e) {
              reject(e);
            }
          },
        },
        {
          text: 'Gallery',
          onPress: async () => {
            try {
              resolve(await pickImage(opt));
            } catch (e) {
              reject(e);
            }
          },
        },
        {
          text: 'Cancel',
          style: 'cancel',
          onPress: () => resolve(null),
        },
      ],
      {
        cancelable: true,
        onDismiss: () => resolve(null),
      }
    );
  });
}


// QR Code: Gallery only
const pickQrImage = async () => {
  const data = await pickImage({ quality: 0.5, maxLen: 900000 });
  return data ? uploadNearKartImage(data, 'qr') : null;
};


// Shop Photo: Camera + Gallery
const pickShopPhoto = async () => {
  const data = await choosePhoto({ aspect: [1, 1], quality: 0.4, maxLen: 450000 });
  return data ? uploadNearKartImage(data, 'shop') : null;
};


// Product Photo: Camera + Gallery
const pickProductPhoto = async () => {
  const data = await choosePhoto({ aspect: [1, 1], quality: 0.35, maxLen: 300000 });
  return data ? uploadNearKartImage(data, 'products') : null;
};

// Advertisement photo: horizontal banner, JPEG, maximum 500 KB.
async function pickAdPhoto() {
  if (!Pick || !ImgManip) throw new Error('Advertisement photo upload is unavailable. Please update the app.');
  const perm = await Pick.requestMediaLibraryPermissionsAsync();
  if (!perm || perm.granted === false) throw new Error('Photo permission was not given');
  const r = await Pick.launchImageLibraryAsync({
    mediaTypes: Pick.MediaTypeOptions ? Pick.MediaTypeOptions.Images : ['images'],
    allowsEditing: true, aspect: [16, 9], quality: 1, base64: false,
  });
  if (!r || r.canceled || r.cancelled) return null;
  const asset = r.assets && r.assets[0];
  if (!asset || !asset.uri) throw new Error('Could not read the advertisement photo.');
  const widths = [1280, 1120, 960, 840, 720, 640];
  const qualities = [0.84, 0.76, 0.68, 0.60, 0.52, 0.44];
  for (let i = 0; i < widths.length; i += 1) {
    for (let j = 0; j < qualities.length; j += 1) {
      const out = await ImgManip.manipulateAsync(asset.uri, [{ resize: { width: widths[i] } }],
        { compress: qualities[j], format: ImgManip.SaveFormat ? ImgManip.SaveFormat.JPEG : 'jpeg', base64: true });
      const bytes = base64Bytes(out && out.base64);
      if (out && out.uri && out.base64 && bytes > 0 && bytes <= 500 * 1024) return { uri: out.uri, bytes, dataUri: 'data:image/jpeg;base64,' + out.base64 };
    }
  }
  throw new Error('Photo ko 500 KB ke andar compress nahi kar paye. Dusri photo try karo.');
}


// ======================================================================
// LANGUAGE (English / Hindi / Odia). Text missing here simply stays English.
// [English, Hindi, Odia]   {0} {1} = any text, {n} = number
// ======================================================================
let LANG = 'en';
const LANGS = [['en', 'English'], ['hi', 'हिन्दी'], ['or', 'ଓଡ଼ିଆ']];
const D = [
  ['Home', 'होम', 'ହୋମ୍'],
  ['Categories', 'श्रेणियाँ', 'ବର୍ଗ'],
  ['Cart', 'कार्ट', 'କାର୍ଟ'],
  ['Orders', 'ऑर्डर', 'ଅର୍ଡର'],
  ['Profile', 'प्रोफ़ाइल', 'ପ୍ରୋଫାଇଲ୍'],
  ['Dashboard', 'डैशबोर्ड', 'ଡ୍ୟାସବୋର୍ଡ'],
  ['Products', 'प्रोडक्ट', 'ପ୍ରଡକ୍ଟ'],
  ['More', 'और', 'ଅଧିକ'],
  ['Add', 'जोड़ें', 'ଯୋଡ଼ନ୍ତୁ'],
  ['← Back', '← वापस', '← ପଛକୁ'],
  ['Close', 'बंद करें', 'ବନ୍ଦ କରନ୍ତୁ'],
  ['Language', 'भाषा', 'ଭାଷା'],
  ['Save', 'सेव करें', 'ସେଭ୍ କରନ୍ତୁ'],
  ['Login', 'लॉगिन', 'ଲଗ୍‌ଇନ୍'],
  ['Log Out', 'लॉग आउट', 'ଲଗ୍ ଆଉଟ୍'],
  ['Create a new account', 'नया अकाउंट बनाएँ', 'ନୂଆ ଆକାଉଣ୍ଟ ଖୋଲନ୍ତୁ'],
  ['Create account', 'अकाउंट बनाएँ', 'ଆକାଉଣ୍ଟ ଖୋଲନ୍ତୁ'],
  ['Already have an account? Log in',
    'पहले से अकाउंट है? लॉगिन करें',
    'ଆଗରୁ ଆକାଉଣ୍ଟ ଅଛି? ଲଗ୍‌ଇନ୍ କରନ୍ତୁ'],
  ['Email', 'ईमेल', 'ଇମେଲ୍'],
  ['Password (6+ characters)', 'पासवर्ड (6+ अक्षर)', 'ପାସୱାର୍ଡ (6+ ଅକ୍ଷର)'],
  ['Please wait...', 'कृपया प्रतीक्षा करें...', 'ଦୟାକରି ଅପେକ୍ଷା କରନ୍ତୁ...'],
  ['Enter a valid email and a password of 6+ characters',
    'सही ईमेल और 6+ अक्षर का पासवर्ड डालें',
    'ସଠିକ୍ ଇମେଲ୍ ଓ 6+ ଅକ୍ଷରର ପାସୱାର୍ଡ ଦିଅନ୍ତୁ'],
  ['Account created. Please log in.',
    'अकाउंट बन गया। कृपया लॉगिन करें।',
    'ଆକାଉଣ୍ଟ ଖୋଲାଗଲା। ଦୟାକରି ଲଗ୍‌ଇନ୍ କରନ୍ତୁ।'],
  ['Email login is for testing. Phone OTP will come at launch.',
    'ईमेल लॉगिन सिर्फ़ टेस्ट के लिए है। लॉन्च पर फ़ोन OTP आएगा।',
    'ଇମେଲ୍ ଲଗ୍‌ଇନ୍ କେବଳ ପରୀକ୍ଷା ପାଇଁ। ଲଞ୍ଚ ସମୟରେ ଫୋନ୍ OTP ଆସିବ।'],
  ['Welcome to NearKart', 'NearKart में स्वागत है', 'NearKart କୁ ସ୍ୱାଗତ'],
  ['Login or sign up to continue',
    'आगे बढ़ने के लिए लॉगिन या साइन-अप करें',
    'ଆଗକୁ ବଢ଼ିବାକୁ ଲଗ୍‌ଇନ୍ କିମ୍ବା ସାଇନ୍-ଅପ୍ କରନ୍ତୁ'],
  ['Continue browsing', 'ब्राउज़ करते रहें', 'ବ୍ରାଉଜ୍ ଜାରି ରଖନ୍ତୁ'],
  ['Hello,', 'नमस्ते,', 'ନମସ୍କାର,'],
  ['Shopper!', 'ग्राहक!', 'ଗ୍ରାହକ!'],
  ['Delivering to', 'डिलीवरी:', 'ଡେଲିଭରି:'],
  ['Select your location', 'अपनी लोकेशन चुनें', 'ଆପଣଙ୍କ ଲୋକେସନ୍ ବାଛନ୍ତୁ'],
  ['Use my current location',
    'मेरी मौजूदा लोकेशन इस्तेमाल करें',
    'ମୋ ବର୍ତ୍ତମାନ ଲୋକେସନ୍ ବ୍ୟବହାର କରନ୍ତୁ'],
  ['Please enable your location to continue.', 'जारी रखने के लिए कृपया अपनी लोकेशन चालू करें।', 'ଜାରି ରଖିବାକୁ ଦୟାକରି ଆପଣଙ୍କ ଲୋକେସନ୍ ଚାଲୁ କରନ୍ତୁ।'],
  ['Use current location', 'मौजूदा लोकेशन इस्तेमाल करें', 'ବର୍ତ୍ତମାନର ଲୋକେସନ୍ ବ୍ୟବହାର କରନ୍ତୁ'],
  ['Charges kaise lagte hain', 'डिलीवरी शुल्क कैसे लगता है', 'ଡେଲିଭରି ଚାର୍ଜ କିପରି ଲାଗେ'],
  ['Seller delivery charges load ho rahe hain', 'दुकान का डिलीवरी शुल्क लोड हो रहा है', 'ଦୋକାନର ଡେଲିଭରି ଚାର୍ଜ ଲୋଡ୍ ହେଉଛି'],
  ['Seller delivery charges load nahi ho paaye. Retry karein.', 'डिलीवरी शुल्क लोड नहीं हो पाया। दोबारा कोशिश करें।', 'ଡେଲିଭରି ଚାର୍ଜ ଲୋଡ୍ ହୋଇପାରିଲା ନାହିଁ। ପୁଣି ଚେଷ୍ଟା କରନ୍ତୁ।'],
  ['Camera se photo lo ya Gallery se upload karo.', 'कैमरे से फोटो लें या गैलरी से अपलोड करें।', 'କ୍ୟାମେରାରେ ଫଟୋ ନିଅନ୍ତୁ କିମ୍ବା ଗ୍ୟାଲେରୀରୁ ଅପଲୋଡ୍ କରନ୍ତୁ।'],
  ['PDF print nahi ho paaya:', 'PDF प्रिंट नहीं हो पाया:', 'PDF ପ୍ରିଣ୍ଟ ହୋଇପାରିଲା ନାହିଁ:'],
  ['Seller ke configured area/time charges apply honge. 5 km ke baad har extra km par ₹10. Distance GPS coordinates se calculate hota hai.', 'दुकान के तय क्षेत्र/समय के शुल्क लागू होंगे। 5 km के बाद हर अतिरिक्त km पर ₹10 लगेगा। दूरी GPS से मापी जाती है।', 'ଦୋକାନର ନିର୍ଦ୍ଧାରିତ ଅଞ୍ଚଳ/ସମୟ ଚାର୍ଜ ଲାଗୁ ହେବ। 5 km ପରେ ପ୍ରତ୍ୟେକ ଅତିରିକ୍ତ km ପାଇଁ ₹10। ଦୂରତା GPS ଦ୍ୱାରା ଗଣନା ହୁଏ।'],
  ['Delivery Location', 'डिलीवरी लोकेशन', 'ଡେଲିଭରି ଲୋକେସନ୍'],
  ['Search products, shops, and categories',
    'प्रोडक्ट, दुकान और श्रेणी खोजें',
    'ପ୍ରଡକ୍ଟ, ଦୋକାନ ଓ ବର୍ଗ ଖୋଜନ୍ତୁ'],
  ['Explore Categories', 'श्रेणियाँ देखें', 'ବର୍ଗ ଦେଖନ୍ତୁ'],
  ['View All →', 'सभी देखें →', 'ସବୁ ଦେଖନ୍ତୁ →'],
  ['View All', 'सभी देखें', 'ସବୁ ଦେଖନ୍ତୁ'],
  ['Great deals', 'शानदार डील्स', 'ଭଲ ଡିଲ୍'],
  ['near you', 'आपके पास', 'ଆପଣଙ୍କ ପାଖରେ'],
  ['Discover offers from local shops',
    'स्थानीय दुकानों के ऑफ़र देखें',
    'ସ୍ଥାନୀୟ ଦୋକାନର ଅଫର୍ ଦେଖନ୍ତୁ'],
  ['Shops Near You', 'आपके पास की दुकानें', 'ଆପଣଙ୍କ ପାଖ ଦୋକାନ'],
  ['Popular Products', 'लोकप्रिय प्रोडक्ट', 'ଲୋକପ୍ରିୟ ପ୍ରଡକ୍ଟ'],
  ['Open now', 'अभी खुला', 'ବର୍ତ୍ତମାନ ଖୋଲା'],
  ['No shops have joined yet.',
    'अभी कोई दुकान नहीं जुड़ी है।',
    'ଏପର୍ଯ୍ୟନ୍ତ କୌଣସି ଦୋକାନ ଯୋଡ଼ି ହୋଇନାହିଁ।'],
  ['No results found.', 'कोई नतीजा नहीं मिला।', 'କୌଣସି ଫଳାଫଳ ମିଳିଲା ନାହିଁ।'],
  ['All Categories', 'सभी श्रेणियाँ', 'ସମସ୍ତ ବର୍ଗ'],
  ['Search in this shop', 'इस दुकान में खोजें', 'ଏହି ଦୋକାନରେ ଖୋଜନ୍ତୁ'],
  ['Price range (₹)', 'कीमत सीमा (₹)', 'ମୂଲ୍ୟ ସୀମା (₹)'],
  ['Min', 'कम से कम', 'ସର୍ବନିମ୍ନ'],
  ['Max', 'ज़्यादा से ज़्यादा', 'ସର୍ବାଧିକ'],
  ['All', 'सभी', 'ସମସ୍ତ'],
  ['No products found.', 'कोई प्रोडक्ट नहीं मिला।', 'କୌଣସି ପ୍ରଡକ୍ଟ ମିଳିଲା ନାହିଁ।'],
  ['Out of stock', 'स्टॉक खत्म', 'ଷ୍ଟକ୍ ସରିଛି'],
  ['Only {0} left', 'सिर्फ़ {0} बचा है', 'କେବଳ {0} ବାକି ଅଛି'],
  ['View Cart →', 'कार्ट देखें →', 'କାର୍ଟ ଦେଖନ୍ତୁ →'],
  ['{n} items •', '{n} आइटम •', '{n} ଆଇଟମ୍ •'],
  ['● Open', '● खुला', '● ଖୋଲା'],
  ['● Closed', '● बंद', '● ବନ୍ଦ'],
  ['New', 'नया', 'ନୂଆ'],
  ['How much do you need?', 'कितना चाहिए?', 'କେତେ ଦରକାର?'],
  ['Or type your own amount', 'या अपनी मात्रा लिखें', 'କିମ୍ବା ନିଜେ ପରିମାଣ ଲେଖନ୍ତୁ'],
  ['(e.g. 750 g)', '(जैसे 750 g)', '(ଯେପରି 750 g)'],
  ['Not enough stock', 'इतना स्टॉक नहीं है', 'ଏତେ ଷ୍ଟକ୍ ନାହିଁ'],
  ['In stock', 'स्टॉक में है', 'ଷ୍ଟକ୍‌ରେ ଅଛି'],
  ['Add to cart • {0}', 'कार्ट में जोड़ें • {0}', 'କାର୍ଟରେ ଯୋଡ଼ନ୍ତୁ • {0}'],
  ['Enter a valid amount', 'सही मात्रा डालें', 'ସଠିକ୍ ପରିମାଣ ଦିଅନ୍ତୁ'],
  ['The shop is closed right now.', 'दुकान अभी बंद है।', 'ଦୋକାନ ବର୍ତ୍ତମାନ ବନ୍ଦ ଅଛି।'],
  ['Your cart is empty.', 'आपका कार्ट खाली है।', 'ଆପଣଙ୍କ କାର୍ଟ ଖାଲି ଅଛି।'],
  ['Open a shop and add products.',
    'कोई दुकान खोलकर प्रोडक्ट जोड़ें।',
    'କୌଣସି ଦୋକାନ ଖୋଲି ପ୍ରଡକ୍ଟ ଯୋଡ଼ନ୍ତୁ।'],
  ['Remove', 'हटाएँ', 'ହଟାନ୍ତୁ'],
  ['Total', 'कुल', 'ମୋଟ'],
  ['Delivery: agree with the shop (free for now)',
    'डिलीवरी: दुकान से तय करें (अभी मुफ़्त)',
    'ଡେଲିଭରି: ଦୋକାନ ସହ ଠିକ୍ କରନ୍ତୁ (ବର୍ତ୍ତମାନ ମାଗଣା)'],
  ['Delivery details', 'डिलीवरी की जानकारी', 'ଡେଲିଭରି ବିବରଣୀ'],
  ['Your name', 'आपका नाम', 'ଆପଣଙ୍କ ନାମ'],
  ['Phone (10 digits)', 'फ़ोन (10 अंक)', 'ଫୋନ୍ (10 ଅଙ୍କ)'],
  ['Full address', 'पूरा पता', 'ପୂର୍ଣ୍ଣ ଠିକଣା'],
  ['Payment', 'भुगतान', 'ପେମେଣ୍ଟ'],
  ['Cash on Delivery', 'कैश ऑन डिलीवरी', 'କ୍ୟାସ୍ ଅନ୍ ଡେଲିଭରି'],
  ['Selected', 'चुना हुआ', 'ବଛାଯାଇଛି'],
  ['UPI online payment is coming soon.',
    'UPI ऑनलाइन भुगतान जल्द आएगा।',
    'UPI ଅନଲାଇନ୍ ପେମେଣ୍ଟ ଶୀଘ୍ର ଆସିବ।'],
  ['Place order • {0}', 'ऑर्डर करें • {0}', 'ଅର୍ଡର କରନ୍ତୁ • {0}'],
  ['Enter name, 10-digit phone and address',
    'नाम, 10 अंक का फ़ोन और पता भरें',
    'ନାମ, 10 ଅଙ୍କର ଫୋନ୍ ଓ ଠିକଣା ଦିଅନ୍ତୁ'],
  ['Different shop', 'दूसरी दुकान', 'ଅନ୍ୟ ଦୋକାନ'],
  ['Your cart has items from another shop. Clear it?',
    'आपके कार्ट में दूसरी दुकान का सामान है। उसे हटा दें?',
    'ଆପଣଙ୍କ କାର୍ଟରେ ଅନ୍ୟ ଦୋକାନର ସାମଗ୍ରୀ ଅଛି। ହଟାଇବେ?'],
  ['Yes', 'हाँ', 'ହଁ'],
  ['No', 'नहीं', 'ନା'],
  ['Order placed', 'ऑर्डर', 'ଅର୍ଡର'],
  ['successfully!', 'सफलतापूर्वक हो गया!', 'ସଫଳତାର ସହ ହୋଇଗଲା!'],
  ['will confirm within 10 minutes',
    '10 मिनट में कन्फ़र्म करेगी',
    '10 ମିନିଟ୍ ମଧ୍ୟରେ ନିଶ୍ଚିତ କରିବେ'],
  ['View my orders', 'मेरे ऑर्डर देखें', 'ମୋ ଅର୍ଡର ଦେଖନ୍ତୁ'],
  ['Go to Home', 'होम पर जाएँ', 'ହୋମ୍‌କୁ ଯାଆନ୍ତୁ'],
  ['My Orders', 'मेरे ऑर्डर', 'ମୋ ଅର୍ଡର'],
  ['Track live orders and view past purchases',
    'लाइव ऑर्डर ट्रैक करें और पुरानी खरीदारी देखें',
    'ଲାଇଭ୍ ଅର୍ଡର ଟ୍ରାକ୍ କରନ୍ତୁ ଓ ପୁରୁଣା କିଣାକିଣି ଦେଖନ୍ତୁ'],
  ['No orders yet.', 'अभी कोई ऑर्डर नहीं।', 'ଏପର୍ଯ୍ୟନ୍ତ କୌଣସି ଅର୍ଡର ନାହିଁ।'],
  ['Cancel order', 'ऑर्डर रद्द करें', 'ଅର୍ଡର ବାତିଲ୍ କରନ୍ତୁ'],
  ['Accepted', 'स्वीकार किया', 'ଗ୍ରହଣ ହୋଇଛି'],
  ['Out for delivery', 'डिलीवरी के लिए निकला', 'ଡେଲିଭରି ପାଇଁ ବାହାରିଛି'],
  ['Delivered', 'पहुँच गया', 'ପହଞ୍ଚିଗଲା'],
  ['Cancelled', 'रद्द', 'ବାତିଲ୍'],
  ['Preparing', 'तैयार हो रहा है', 'ପ୍ରସ୍ତୁତ ହେଉଛି'],
  ['Ready', 'तैयार', 'ପ୍ରସ୍ତୁତ'],
  ['New {n}', 'नया {n}', 'ନୂଆ {n}'],
  ['Accepted {n}', 'स्वीकार किया {n}', 'ଗ୍ରହଣ {n}'],
  ['Out for delivery {n}', 'डिलीवरी पर {n}', 'ଡେଲିଭରିରେ {n}'],
  ['Delivered {n}', 'पहुँचा {n}', 'ପହଞ୍ଚିଛି {n}'],
  ['Cancelled {n}', 'रद्द {n}', 'ବାତିଲ୍ {n}'],
  ['Preparing {n}', 'तैयार हो रहा {n}', 'ପ୍ରସ୍ତୁତ ହେଉଛି {n}'],
  ['Ready {n}', 'तैयार {n}', 'ପ୍ରସ୍ତୁତ {n}'],
  ['Cancelled by customer', 'ग्राहक ने रद्द किया', 'ଗ୍ରାହକ ବାତିଲ୍ କଲେ'],
  ['Rejected by shop', 'दुकान ने अस्वीकार किया', 'ଦୋକାନ ପ୍ରତ୍ୟାଖ୍ୟାନ କଲା'],
  ['Shop did not respond within 10 minutes',
    'दुकान ने 10 मिनट में जवाब नहीं दिया',
    'ଦୋକାନ 10 ମିନିଟ୍ ମଧ୍ୟରେ ଉତ୍ତର ଦେଲା ନାହିଁ'],
  ['My Order', 'मेरा ऑर्डर', 'ମୋ ଅର୍ଡର'],
  ['Help', 'मदद', 'ସାହାଯ୍ୟ'],
  ['Estimated Delivery', 'अनुमानित डिलीवरी', 'ଅନୁମାନିତ ଡେଲିଭରି'],
  ['Order Status', 'ऑर्डर की स्थिति', 'ଅର୍ଡର ସ୍ଥିତି'],
  ['Order Placed', 'ऑर्डर हो गया', 'ଅର୍ଡର ହୋଇଛି'],
  ['Order Accepted', 'ऑर्डर स्वीकार', 'ଅର୍ଡର ଗ୍ରହଣ'],
  ['Out for Delivery', 'डिलीवरी के लिए निकला', 'ଡେଲିଭରି ପାଇଁ ବାହାରିଛି'],
  ['Your order has been placed', 'आपका ऑर्डर हो गया है', 'ଆପଣଙ୍କ ଅର୍ଡର ହୋଇଛି'],
  ['The shop accepted your order',
    'दुकान ने आपका ऑर्डर स्वीकार किया',
    'ଦୋକାନ ଆପଣଙ୍କ ଅର୍ଡର ଗ୍ରହଣ କଲା'],
  ['Seller is preparing your order',
    'विक्रेता आपका ऑर्डर तैयार कर रहा है',
    'ବିକ୍ରେତା ଆପଣଙ୍କ ଅର୍ଡର ପ୍ରସ୍ତୁତ କରୁଛନ୍ତି'],
  ['Your order will be ready soon',
    'आपका ऑर्डर जल्द तैयार होगा',
    'ଆପଣଙ୍କ ଅର୍ଡର ଶୀଘ୍ର ପ୍ରସ୍ତୁତ ହେବ'],
  ['Your order is on the way', 'आपका ऑर्डर रास्ते में है', 'ଆପଣଙ୍କ ଅର୍ଡର ବାଟରେ ଅଛି'],
  ['Your order will be delivered', 'आपका ऑर्डर पहुँचाया जाएगा', 'ଆପଣଙ୍କ ଅର୍ଡର ପହଞ୍ଚାଯିବ'],
  ['Order cancelled', 'ऑर्डर रद्द हुआ', 'ଅର୍ଡର ବାତିଲ୍ ହୋଇଛି'],
  ['Delivery Information', 'डिलीवरी की जानकारी', 'ଡେଲିଭରି ସୂଚନା'],
  ['Home Delivery', 'होम डिलीवरी', 'ହୋମ୍ ଡେଲିଭରି'],
  ['View on Map', 'मैप पर देखें', 'ମ୍ୟାପ୍‌ରେ ଦେଖନ୍ତୁ'],
  ['Order Summary', 'ऑर्डर सारांश', 'ଅର୍ଡର ସାରାଂଶ'],
  ['Items', 'आइटम', 'ଆଇଟମ୍'],
  ['Subtotal', 'उप-कुल', 'ଉପମୋଟ'],
  ['Delivery Charge', 'डिलीवरी शुल्क', 'ଡେଲିଭରି ଚାର୍ଜ'],
  ['Free', 'मुफ़्त', 'ମାଗଣା'],
  ['Total Amount', 'कुल रकम', 'ମୋଟ ରାଶି'],
  ['View Details', 'विवरण देखें', 'ବିବରଣୀ ଦେଖନ୍ତୁ'],
  ['Need Help?', 'मदद चाहिए?', 'ସାହାଯ୍ୟ ଦରକାର?'],
  ['Chat with us or call the store',
    'हमसे चैट करें या दुकान को कॉल करें',
    'ଆମ ସହ ଚାଟ୍ କରନ୍ତୁ କିମ୍ବା ଦୋକାନକୁ କଲ୍ କରନ୍ତୁ'],
  ['Reorder', 'दोबारा ऑर्डर करें', 'ପୁନଃ ଅର୍ଡର କରନ୍ତୁ'],
  ['Products not available', 'प्रोडक्ट उपलब्ध नहीं हैं', 'ପ୍ରଡକ୍ଟ ଉପଲବ୍ଧ ନାହିଁ'],
  ['Order Details', 'ऑर्डर विवरण', 'ଅର୍ଡର ବିବରଣୀ'],
  ['Call', 'कॉल', 'କଲ୍'],
  ['Order Items', 'ऑर्डर आइटम', 'ଅର୍ଡର ଆଇଟମ୍'],
  ['View Bill / Invoice', 'बिल / इनवॉइस देखें', 'ବିଲ୍ / ଇନଭଏସ୍ ଦେଖନ୍ତୁ'],
  ['Update Order Status', 'ऑर्डर स्थिति अपडेट करें', 'ଅର୍ଡର ସ୍ଥିତି ଅପଡେଟ୍ କରନ୍ତୁ'],
  ['Update the status as per the order progress.',
    'ऑर्डर की प्रगति के अनुसार स्थिति अपडेट करें।',
    'ଅର୍ଡର ଅଗ୍ରଗତି ଅନୁସାରେ ସ୍ଥିତି ଅପଡେଟ୍ କରନ୍ତୁ।'],
  ['Accept Order', 'ऑर्डर स्वीकार करें', 'ଅର୍ଡର ଗ୍ରହଣ କରନ୍ତୁ'],
  ['Reject Order', 'ऑर्डर अस्वीकार करें', 'ଅର୍ଡର ପ୍ରତ୍ୟାଖ୍ୟାନ'],
  ['Start Preparing', 'तैयारी शुरू करें', 'ପ୍ରସ୍ତୁତି ଆରମ୍ଭ'],
  ['Mark as Ready', 'तैयार चिह्नित करें', 'ପ୍ରସ୍ତୁତ ବୋଲି ଚିହ୍ନିତ'],
  ['Mark as Delivered', 'डिलीवर चिह्नित करें', 'ଡେଲିଭର୍ ବୋଲି ଚିହ୍ନିତ'],
  ['Pickup', 'पिकअप', 'ପିକଅପ୍'],
  ['Pickup from shop', 'दुकान से पिकअप', 'ଦୋକାନରୁ ପିକଅପ୍'],
  ['Delivery type', 'डिलीवरी का तरीका', 'ଡେଲିଭରି ପ୍ରକାର'],
  ['UPI', 'UPI', 'UPI'],
  ['Load more', 'और दिखाएँ', 'ଅଧିକ ଦେଖାନ୍ତୁ'],
  ['Inactive', 'निष्क्रिय', 'ନିଷ୍କ୍ରିୟ'],
  ['Activate', 'चालू करें', 'ଚାଲୁ କରନ୍ତୁ'],
  ['Deactivate', 'बंद करें', 'ବନ୍ଦ କରନ୍ତୁ'],
  ['You may also like', 'आपको ये भी पसंद आ सकते हैं', 'ଆପଣଙ୍କୁ ଏସବୁ ମଧ୍ୟ ଭଲ ଲାଗିପାରେ'],
  ['Out of stock here. Available alternatives:',
    'यहाँ स्टॉक खत्म है। उपलब्ध विकल्प:',
    'ଏଠାରେ ଷ୍ଟକ୍ ସରିଛି। ଉପଲବ୍ଧ ବିକଳ୍ପ:'],
  ['Original price (₹, optional)', 'असली कीमत (₹, वैकल्पिक)', 'ମୂଳ ମୂଲ୍ୟ (₹, ଇଚ୍ଛାଧୀନ)'],
  ['Description (optional)', 'विवरण (वैकल्पिक)', 'ବିବରଣୀ (ଇଚ୍ଛାଧୀନ)'],
  ['Low stock alert at', 'कम स्टॉक अलर्ट', 'କମ୍ ଷ୍ଟକ୍ ଆଲର୍ଟ'],
  ['Save profile', 'प्रोफ़ाइल सेव करें', 'ପ୍ରୋଫାଇଲ୍ ସେଭ୍ କରନ୍ତୁ'],
  ['UPI payment is confirmed only after the shop verifies it.',
    'UPI भुगतान तभी पक्का होगा जब दुकान उसे जाँच ले।',
    'UPI ପେମେଣ୍ଟ ଦୋକାନ ଯାଞ୍ଚ କଲା ପରେ ହିଁ ନିଶ୍ଚିତ ହେବ।'],
  ['Payment Account', 'पेमेंट अकाउंट', 'ପେମେଣ୍ଟ ଆକାଉଣ୍ଟ'],
  ['UPI ID', 'UPI आईडी', 'UPI ଆଇଡି'],
  ['UTR Number', 'UTR नंबर', 'UTR ନମ୍ବର'],
  ['Payment verified', 'भुगतान सत्यापित', 'ପେମେଣ୍ଟ ଯାଞ୍ଚ ହୋଇଛି'],
  ['Pay with UPI', 'UPI से भुगतान करें', 'UPI ରେ ପେମେଣ୍ଟ କରନ୍ତୁ'],
  ['Open UPI app', 'UPI ऐप खोलें', 'UPI ଆପ୍ ଖୋଲନ୍ତୁ'],
  ['Guest', 'अतिथि', 'ଅତିଥି'],
  ['Saved Addresses', 'सेव किए पते', 'ସେଭ୍ ଠିକଣା'],
  ['Customer Support', 'कस्टमर सपोर्ट', 'ଗ୍ରାହକ ସହାୟତା'],
  ['Instant chat & order queries', 'चैट और ऑर्डर संबंधी सवाल', 'ଚାଟ୍ ଓ ଅର୍ଡର ପ୍ରଶ୍ନ'],
  ['End shopping session', 'शॉपिंग सेशन खत्म करें', 'ସେସନ୍ ଶେଷ କରନ୍ତୁ'],
  ['Manage inventory, live orders & shop promotion',
    'इन्वेंटरी, लाइव ऑर्डर और दुकान प्रमोशन संभालें',
    'ଇନଭେଣ୍ଟୋରୀ, ଲାଇଭ୍ ଅର୍ଡର ଓ ପ୍ରଚାର ସମ୍ଭାଳନ୍ତୁ'],
  ['Enter Partner Hub', 'पार्टनर हब खोलें', 'ପାର୍ଟନର୍ ହବ୍ ଖୋଲନ୍ତୁ'],
  ['Become a NearKart Partner', 'NearKart पार्टनर बनें', 'NearKart ପାର୍ଟନର୍ ହୁଅନ୍ତୁ'],
  ['Login to become a Partner', 'पार्टनर बनने के लिए लॉगिन करें', 'ପାର୍ଟନର୍ ହେବାକୁ ଲଗ୍‌ଇନ୍ କରନ୍ତୁ'],
  ['Sell your products online and reach shoppers near you',
    'अपने प्रोडक्ट ऑनलाइन बेचें और पास के ग्राहकों तक पहुँचें',
    'ଆପଣଙ୍କ ପ୍ରଡକ୍ଟ ଅନଲାଇନ୍ ବିକ୍ରି କରନ୍ତୁ'],
  ['Establish Your Local Business Presence',
    'अपने लोकल बिज़नेस की पहचान बनाएँ',
    'ଆପଣଙ୍କ ସ୍ଥାନୀୟ ବ୍ୟବସାୟର ପରିଚୟ ତିଆରି କରନ୍ତୁ'],
  ['Create your unique shop profile and connect directly with local customers. A simple process to list your products and take orders.',
    'अपनी दुकान की अनोखी प्रोफ़ाइल बनाएँ और सीधे स्थानीय ग्राहकों से जुड़ें। प्रोडक्ट लिस्ट करने और ऑर्डर लेने की आसान प्रक्रिया।',
    'ଆପଣଙ୍କ ଦୋକାନର ନିଜସ୍ୱ ପ୍ରୋଫାଇଲ୍ ତିଆରି କରନ୍ତୁ ଏବଂ ସିଧାସଳଖ ସ୍ଥାନୀୟ ଗ୍ରାହକଙ୍କ ସହ ଯୋଡ଼ିହୁଅନ୍ତୁ। ପ୍ରଡକ୍ଟ ତାଲିକାଭୁକ୍ତ କରିବା ଓ ଅର୍ଡର ନେବା ପାଇଁ ସହଜ ପ୍ରକ୍ରିୟା।'],
  ['Create a Shop Profile', 'दुकान प्रोफ़ाइल बनाएँ', 'ଦୋକାନ ପ୍ରୋଫାଇଲ୍ ତିଆରି କରନ୍ତୁ'],
  ['Register your shop', 'अपनी दुकान जोड़ें', 'ଆପଣଙ୍କ ଦୋକାନ ଯୋଡ଼ନ୍ତୁ'],
  ['Shop name', 'दुकान का नाम', 'ଦୋକାନର ନାମ'],
  ['Owner name', 'मालिक का नाम', 'ମାଲିକଙ୍କ ନାମ'],
  ['Phone number', 'फ़ोन नंबर', 'ଫୋନ୍ ନମ୍ବର'],
  ['Village / Area', 'गाँव / क्षेत्र', 'ଗାଁ / ଅଞ୍ଚଳ'],
  ['Category', 'श्रेणी', 'ବର୍ଗ'],
  ['Open my shop', 'मेरी दुकान खोलें', 'ମୋ ଦୋକାନ ଖୋଲନ୍ତୁ'],
  ['Enter shop name, owner, 10-digit phone and area',
    'दुकान का नाम, मालिक, 10 अंक का फ़ोन और क्षेत्र भरें',
    'ଦୋକାନ ନାମ, ମାଲିକ, 10 ଅଙ୍କର ଫୋନ୍ ଓ ଅଞ୍ଚଳ ଦିଅନ୍ତୁ'],
  ["Today's Summary", 'आज का सारांश', 'ଆଜିର ସାରାଂଶ'],
  ['New Orders', 'नए ऑर्डर', 'ନୂଆ ଅର୍ଡର'],
  ['Total Orders', 'कुल ऑर्डर', 'ମୋଟ ଅର୍ଡର'],
  ['Total Sales', 'कुल बिक्री', 'ମୋଟ ବିକ୍ରି'],
  ['Shop Rating', 'दुकान रेटिंग', 'ଦୋକାନ ରେଟିଂ'],
  ['Live Shop Advertisement', 'लाइव दुकान विज्ञापन', 'ଲାଇଭ୍ ଦୋକାନ ବିଜ୍ଞାପନ'],
  ['Published', 'प्रकाशित', 'ପ୍ରକାଶିତ'],
  ['Empty', 'खाली', 'ଖାଲି'],
  ['Offer (shown to customers)', 'ऑफ़र (ग्राहकों को दिखेगा)', 'ଅଫର୍ (ଗ୍ରାହକଙ୍କୁ ଦେଖାଯିବ)'],
  ['Publish', 'प्रकाशित करें', 'ପ୍ରକାଶ କରନ୍ତୁ'],
  ['Stock alert', 'स्टॉक अलर्ट', 'ଷ୍ଟକ୍ ଆଲର୍ଟ'],
  ['Recent Customer Orders', 'हाल के ग्राहक ऑर्डर', 'ସମ୍ପ୍ରତି ଗ୍ରାହକ ଅର୍ଡର'],
  ['✅ Saved', '✅ सेव हो गया', '✅ ସେଭ୍ ହୋଇଗଲା'],
  ['Seller Orders', 'सेलर ऑर्डर', 'ସେଲର୍ ଅର୍ଡର'],
  ['Real-time incoming orders', 'आने वाले ऑर्डर, रियल-टाइम', 'ଆସୁଥିବା ଅର୍ଡର, ରିଅଲ୍-ଟାଇମ୍'],
  ['No orders in this list.', 'इस सूची में कोई ऑर्डर नहीं।', 'ଏହି ତାଲିକାରେ କୌଣସି ଅର୍ଡର ନାହିଁ।'],
  ['⏱ {n} min left', '⏱ {n} मिनट बाकी', '⏱ {n} ମିନିଟ୍ ବାକି'],
  ['Accept', 'स्वीकार करें', 'ଗ୍ରହଣ କରନ୍ତୁ'],
  ['Reject', 'अस्वीकार करें', 'ପ୍ରତ୍ୟାଖ୍ୟାନ'],
  ['🔔 New order received!', '🔔 नया ऑर्डर आया!', '🔔 ନୂଆ ଅର୍ଡର ଆସିଲା!'],
  ['Tap to view', 'देखने के लिए दबाएँ', 'ଦେଖିବାକୁ ଦବାନ୍ତୁ'],
  ['All Products', 'सभी प्रोडक्ट', 'ସମସ୍ତ ପ୍ରଡକ୍ଟ'],
  ['{n} products in total', 'कुल {n} प्रोडक्ट', 'ମୋଟ {n} ପ୍ରଡକ୍ଟ'],
  ['+ Add Product', '+ प्रोडक्ट जोड़ें', '+ ପ୍ରଡକ୍ଟ ଯୋଡ଼ନ୍ତୁ'],
  ['New product', 'नया प्रोडक्ट', 'ନୂଆ ପ୍ରଡକ୍ଟ'],
  ['Edit product', 'प्रोडक्ट बदलें', 'ପ୍ରଡକ୍ଟ ବଦଳାନ୍ତୁ'],
  ['Name', 'नाम', 'ନାମ'],
  ['Unit (how you sell it)', 'इकाई (कैसे बेचते हैं)', 'ୟୁନିଟ୍ (କେମିତି ବିକ୍ରି କରନ୍ତି)'],
  ['Price (₹ per {0})', 'कीमत (₹ प्रति {0})', 'ମୂଲ୍ୟ (₹ ପ୍ରତି {0})'],
  ['Online stock ({0})', 'ऑनलाइन स्टॉक ({0})', 'ଅନଲାଇନ୍ ଷ୍ଟକ୍ ({0})'],
  ['Shop stock ({0}, counter only)',
    'दुकान का स्टॉक ({0}, सिर्फ़ काउंटर)',
    'ଦୋକାନ ଷ୍ଟକ୍ ({0}, କେବଳ କାଉଣ୍ଟର)'],
  ['Add product', 'प्रोडक्ट जोड़ें', 'ପ୍ରଡକ୍ଟ ଯୋଡ଼ନ୍ତୁ'],
  ['No products yet.', 'अभी कोई प्रोडक्ट नहीं।', 'ଏପର୍ଯ୍ୟନ୍ତ କୌଣସି ପ୍ରଡକ୍ଟ ନାହିଁ।'],
  ['✅ Product added', '✅ प्रोडक्ट जुड़ गया', '✅ ପ୍ରଡକ୍ଟ ଯୋଡ଼ାଗଲା'],
  ['Enter name, price and online stock',
    'नाम, कीमत और ऑनलाइन स्टॉक भरें',
    'ନାମ, ମୂଲ୍ୟ ଓ ଅନଲାଇନ୍ ଷ୍ଟକ୍ ଦିଅନ୍ତୁ'],
  ['Online', 'ऑनलाइन', 'ଅନଲାଇନ୍'],
  ['Shop', 'दुकान', 'ଦୋକାନ'],
  ['Price', 'कीमत', 'ମୂଲ୍ୟ'],
  ['+10 online', '+10 ऑनलाइन', '+10 ଅନଲାଇନ୍'],
  ['Low stock', 'कम स्टॉक', 'କମ୍ ଷ୍ଟକ୍'],
  ['Search products...', 'प्रोडक्ट खोजें...', 'ପ୍ରଡକ୍ଟ ଖୋଜନ୍ତୁ...'],
  ['Product', 'प्रोडक्ट', 'ପ୍ରଡକ୍ଟ'],
  ['Stock', 'स्टॉक', 'ଷ୍ଟକ୍'],
  ['Status', 'स्थिति', 'ସ୍ଥିତି'],
  ['Action', 'कार्य', 'କାର୍ଯ୍ୟ'],
  ['Edit', 'बदलें', 'ବଦଳାନ୍ତୁ'],
  ['Filter', 'फ़िल्टर', 'ଫିଲ୍ଟର୍'],
  ['Shop Management', 'दुकान प्रबंधन', 'ଦୋକାନ ପରିଚାଳନା'],
  ['Manage Your Shop', 'अपनी दुकान संभालें', 'ଆପଣଙ୍କ ଦୋକାନ ପରିଚାଳନା'],
  ['Business Hours', 'व्यापार समय', 'ବ୍ୟବସାୟ ସମୟ'],
  ['Delivery and Pickup', 'डिलीवरी और पिकअप', 'ଡେଲିଭରି ଓ ପିକଅପ୍'],
  ['Products & Sales', 'प्रोडक्ट और बिक्री', 'ପ୍ରଡକ୍ଟ ଓ ବିକ୍ରି'],
  ['Support & Account', 'सपोर्ट और अकाउंट', 'ସହାୟତା ଓ ଆକାଉଣ୍ଟ'],
  ['Inventory', 'इन्वेंटरी', 'ଇନଭେଣ୍ଟୋରୀ'],
  ['Deals and Offers', 'डील्स और ऑफ़र', 'ଡିଲ୍ ଓ ଅଫର୍'],
  ['Sales Report', 'बिक्री रिपोर्ट', 'ବିକ୍ରି ରିପୋର୍ଟ'],
  ['Customers Reviews', 'ग्राहक रिव्यू', 'ଗ୍ରାହକ ରିଭ୍ୟୁ'],
  ['Notification', 'नोटिफ़िकेशन', 'ନୋଟିଫିକେସନ୍'],
  ['Notifications', 'नोटिफ़िकेशन', 'ନୋଟିଫିକେସନ୍'],
  ['New order alert (vibration)', 'नए ऑर्डर पर वाइब्रेशन', 'ନୂଆ ଅର୍ଡରରେ ଭାଇବ୍ରେସନ୍'],
  ['Coming soon', 'जल्द आ रहा है', 'ଶୀଘ୍ର ଆସୁଛି'],
  ['No reviews yet.', 'अभी कोई रिव्यू नहीं।', 'ଏପର୍ଯ୍ୟନ୍ତ କୌଣସି ରିଭ୍ୟୁ ନାହିଁ।'],
  ['Your neighbourhood, your marketplace.',
    'आपका मोहल्ला, आपका बाज़ार।',
    'ଆପଣଙ୍କ ପଡ଼ା, ଆପଣଙ୍କ ବଜାର।'],
  ['Loading...', 'लोड हो रहा है...', 'ଲୋଡ୍ ହେଉଛି...'],
  ['Please turn on GPS / Location services',
    'कृपया GPS / लोकेशन चालू करें',
    'ଦୟାକରି GPS / ଲୋକେସନ୍ ଚାଲୁ କରନ୍ତୁ'],
  // new in this version
  ['Rate your order', 'अपने ऑर्डर को रेट करें', 'ଆପଣଙ୍କ ଅର୍ଡରକୁ ରେଟ୍ କରନ୍ତୁ'],
  ['Submit feedback', 'फ़ीडबैक भेजें', 'ଫିଡବ୍ୟାକ୍ ପଠାନ୍ତୁ'],
  ['Customer Reviews', 'ग्राहक रिव्यू', 'ଗ୍ରାହକ ରିଭ୍ୟୁ'],
  ['Contact us', 'हमसे संपर्क करें', 'ଆମ ସହ ଯୋଗାଯୋଗ କରନ୍ତୁ'],
  ['Email us', 'हमें ईमेल करें', 'ଆମକୁ ଇମେଲ୍ କରନ୍ତୁ'],
  ['Call us', 'हमें कॉल करें', 'ଆମକୁ କଲ୍ କରନ୍ତୁ'],
  ['Shop offers', 'दुकान के ऑफ़र', 'ଦୋକାନ ଅଫର୍'],
  ['New products', 'नए प्रोडक्ट', 'ନୂଆ ପ୍ରଡକ୍ଟ'],
  ['Order updates', 'ऑर्डर अपडेट', 'ଅର୍ଡର ଅପଡେଟ୍'],
  ['Sales Report', 'बिक्री रिपोर्ट', 'ବିକ୍ରି ରିପୋର୍ଟ'],

  ['Hello,', 'नमस्ते,', 'ନମସ୍କାର,'],
  ['Shopper!', 'ग्राहक!', 'ଗ୍ରାହକ!'],
  ['For You', 'आपके लिए', 'ଆପଣଙ୍କ ପାଇଁ'],
  ['Search products, shops, and categories', 'प्रोडक्ट, दुकान और श्रेणियाँ खोजें', 'ପ୍ରଡକ୍ଟ, ଦୋକାନ ଓ ବର୍ଗ ଖୋଜନ୍ତୁ'],
  ['Show Nearby', 'आस-पास दिखाएँ', 'ପାଖ ଦୋକାନ ଦେଖନ୍ତୁ'],
  ['View All Shops →', 'सभी दुकानें देखें →', 'ସମସ୍ତ ଦୋକାନ ଦେଖନ୍ତୁ →'],
  ['Recently Viewed', 'हाल ही में देखे गए', 'ନିକଟରେ ଦେଖିଥିବା'],
  ['No shops found', 'कोई दुकान नहीं मिली', 'କୌଣସି ଦୋକାନ ମିଳିଲା ନାହିଁ'],
  ['Nearest shops appear first based on your location', 'आपकी लोकेशन के अनुसार सबसे नज़दीकी दुकानें पहले दिखेंगी', 'ଆପଣଙ୍କ ଲୋକେସନ୍ ଅନୁସାରେ ନିକଟତମ ଦୋକାନ ପ୍ରଥମେ ଦେଖାଯିବ'],
  ['Shop', 'दुकान', 'ଦୋକାନ'],
  ['Shops', 'दुकानें', 'ଦୋକାନଗୁଡ଼ିକ'],
  ['Shop Subscription', 'दुकान सदस्यता', 'ଦୋକାନ ସଦସ୍ୟତା'],
  ['Featured shop', 'विशेष दुकान', 'ବିଶେଷ ଦୋକାନ'],
  ['Promoted on NearKart', 'NearKart पर प्रचारित', 'NearKart ରେ ପ୍ରଚାରିତ'],
  ['No delivery shops found within your location range.', 'आपकी लोकेशन की सीमा में कोई डिलीवरी दुकान नहीं मिली।', 'ଆପଣଙ୍କ ଲୋକେସନ୍ ସୀମା ମଧ୍ୟରେ କୌଣସି ଡେଲିଭରି ଦୋକାନ ମିଳିଲା ନାହିଁ।'],
  ['Set your current GPS location to see only shops that deliver to you.', 'आप तक डिलीवरी करने वाली दुकानें देखने के लिए अपनी मौजूदा GPS लोकेशन सेट करें।', 'ଆପଣଙ୍କ ପାଖକୁ ଡେଲିଭରି କରୁଥିବା ଦୋକାନ ଦେଖିବାକୁ ନିଜର GPS ଲୋକେସନ୍ ସେଟ୍ କରନ୍ତୁ।'],
  ['Shops Near You', 'आपके पास की दुकानें', 'ଆପଣଙ୍କ ପାଖ ଦୋକାନ'],

];
const TR = { en: {}, hi: {}, or: {} };
D.forEach(([e, h, o]) => { TR.hi[e] = h; TR.or[e] = o; });
const TPL = {};
function tpls(l) {
  if (TPL[l]) return TPL[l];
  TPL[l] = Object.keys(TR[l]).filter((k) => /\{(0|1|n)\}/.test(k)).map((k) => {
    const re = '^' + k.split(/(\{0\}|\{1\}|\{n\})/).map((p) => (p === '{n}' ? '(\\d+)' : /^\{[01]\}$/.test(p) ? '(.+?)' : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('') + '$';
    return [new RegExp(re), TR[l][k]];
  });
  return TPL[l];
}
function trs(v) {
  if (typeof v !== 'string') return v;
  const d = TR[LANG];
  if (!d) return v;
  const m = v.match(/^(\s*)([\s\S]*?)(\s*)$/);
  const core = m[2];
  if (!core) return v;
  if (d[core] !== undefined) return m[1] + d[core] + m[3];
  const t = tpls(LANG);
  for (let i = 0; i < t.length; i++) {
    const mm = core.match(t[i][0]);
    if (mm) return m[1] + t[i][1].replace(/\{0\}|\{n\}/g, () => mm[1]).replace(/\{1\}/g, () => mm[2]) + m[3];
  }
  return v;
}
const trc = (c) => (Array.isArray(c) ? c.map((x) => (typeof x === 'string' ? trs(x) : x)) : trs(c));
// Route every app-owned text node through the same language dictionary.
// User-entered names are unchanged unless they exactly match a dictionary key.
function RNText({ children, ...p }) { return <NativeText allowFontScaling={false} maxFontSizeMultiplier={1} {...p}>{trc(children)}</NativeText>; }
function Text({ children, ...p }) { return <RNText allowFontScaling={false} maxFontSizeMultiplier={1} {...p}>{trc(children)}</RNText>; }
function TextInput({ placeholder, ...p }) { return <RNTextInput allowFontScaling={false} maxFontSizeMultiplier={1} placeholder={trs(placeholder)} {...p} />; }

// ======================================================================
// SUPABASE (plain fetch, no extra package)
//  - network failures -> friendly error
//  - access token auto-refresh (before expiry and on 401), single-flight
//  - refresh failure -> session cleared + ON_EXPIRED callback
// ======================================================================
let SESSION = null;
let ON_EXPIRED = null;
let REFRESHING = null;

async function raw(path, opt, token) {
  const h = { apikey: KEY, 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  if (opt.prefer) h.Prefer = opt.prefer;
  let r;
  try {
    r = await fetch(URL_ + path, {
      method: opt.method || 'GET',
      headers: h,
      body: opt.body !== undefined ? JSON.stringify(opt.body) : undefined,
    });
  } catch (e) {
    const ne = new Error('No internet connection. Please check your network and try again.');
    ne.network = true;
    throw ne;
  }
  let j = null;
  try { j = await r.json(); } catch (e) {}
  if (!r.ok) {
    const err = new Error((j && (j.message || j.msg || j.error_description || j.error)) || 'Error ' + r.status);
    err.status = r.status;
    err.code = j && j.code;
    err.details = j && j.details;
    throw err;
  }
  return j;
}
const expAt = (j) => (j && j.expires_in ? Date.now() + Number(j.expires_in) * 1000 : (j && j.expires_at ? Number(j.expires_at) * 1000 : 0));

const PKCE_KEY = 'nearkart_password_reset_pkce_v1';
let PKCE_MEM = null;

function bytesToHex(bytes) {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function newPkce() {
  if (!Cry) throw new Error('Secure password reset is unavailable. Please update the app.');
  const verifier = bytesToHex(Cry.getRandomBytes(32));
  const digest = await Cry.digestStringAsync(
    Cry.CryptoDigestAlgorithm.SHA256,
    verifier,
    { encoding: Cry.CryptoEncoding.BASE64 }
  );
  const challenge = digest.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  return { v: verifier, c: challenge };
}

async function saveVerifier(verifier) {
  PKCE_MEM = verifier;
  if (!AS) throw new Error('Secure storage is unavailable. Please restart the app and try again.');
  await AS.setItem(PKCE_KEY, verifier);
  const check = await AS.getItem(PKCE_KEY);
  if (check !== verifier) throw new Error('Could not save password reset securely. Please try again.');
}

async function loadVerifier() {
  if (AS) {
    const saved = await AS.getItem(PKCE_KEY);
    if (saved) {
      PKCE_MEM = saved;
      return saved;
    }
  }
  return PKCE_MEM;
}

async function clearVerifier() {
  PKCE_MEM = null;
  if (AS) {
    try { await AS.removeItem(PKCE_KEY); } catch (e) {}
  }
}

async function requestPasswordReset(email) {
  if (!ExLink || !Cry) throw new Error('Password reset is unavailable. Please check the app setup.');
  const address = String(email || '').trim().toLowerCase();
  if (!address || !address.includes('@')) throw new Error('Please enter a valid email address.');

  const pkce = await newPkce();
  const previous = await loadVerifier();

  try {
    await saveVerifier(pkce.v);
    const redirect = ExLink.createURL('reset-password');
    await raw('/auth/v1/recover?redirect_to=' + encodeURIComponent(redirect), {
      method: 'POST',
      body: {
        email: address,
        code_challenge: pkce.c,
        code_challenge_method: 's256',
      },
    });
  } catch (e) {
    if (previous) {
      try { await saveVerifier(previous); } catch (ignored) {}
    } else {
      await clearVerifier();
    }
    throw e;
  }
}
function refreshSession() {
  if (!SESSION || !SESSION.refresh) return Promise.reject(new Error('Session expired. Please log in again.'));
  if (!REFRESHING) {
    const old = SESSION;
    REFRESHING = raw('/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: old.refresh } })
      .then((j) => {
        SESSION = { ...(SESSION || old), token: j.access_token, refresh: j.refresh_token || old.refresh, expires_at: expAt(j) };
        sessionStore.set(JSON.stringify(SESSION));
        return SESSION;
      })
      .finally(() => { REFRESHING = null; });
  }
  return REFRESHING;
}
// true = refreshed, false = session is dead (cleared), throws only for network problems
async function tryRefresh() {
  try { await refreshSession(); return true; }
  catch (e) {
    if (e.network) throw e;
    SESSION = null; sessionStore.del();
    if (ON_EXPIRED) ON_EXPIRED();
    return false;
  }
}
async function api(path, opt = {}) {
  if (SESSION && SESSION.expires_at && Date.now() > SESSION.expires_at - 30000) {
    if (!(await tryRefresh())) throw new Error('Session expired. Please log in again.');
  }
  try {
    return await raw(path, opt, SESSION && SESSION.token);
  } catch (e) {
    if (SESSION && SESSION.refresh && (e.status === 401 || /jwt/i.test(e.message || ''))) {
      if (!(await tryRefresh())) throw new Error('Session expired. Please log in again.');
      return raw(path, opt, SESSION.token);
    }
    throw e;
  }
}
const rpc = (name, body) => api('/rest/v1/rpc/' + name, { method: 'POST', body: body || {} });

// NearKart image storage (separate Supabase project; public key only).
const IMAGE_URL = 'https://gaizxgufrqmmqptcycnm.supabase.co';
const IMAGE_KEY = 'sb_publishable_Ut-JmbeEfQ84Z8zoj8johg_gsKDlzQt';
async function uploadNearKartImage(dataUri, folder) {
  if (!dataUri || typeof dataUri !== 'string' || dataUri.indexOf('data:image/') !== 0) return dataUri || null;
  if (!SESSION || !SESSION.token) throw new Error('Please log in again before uploading an image.');
  await api('/auth/v1/user'); // refresh the main NearKart session if needed
  const response = await fetch(IMAGE_URL + '/functions/v1/upload-nearkart-image', {
    method: 'POST',
    headers: {
      apikey: IMAGE_KEY,
      Authorization: 'Bearer ' + SESSION.token,
      'x-main-apikey': KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ data_uri: dataUri, folder }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.url) {
    throw new Error(result.error || 'Image upload failed. Please try again.');
  }
  return result.url;
}
async function deleteNearKartImage(url) {
  if (!url || typeof url !== 'string' || !SESSION?.token) return { deleted: false, skipped: true };
  const response = await fetch(IMAGE_URL + '/functions/v1/delete-nearkart-image', {
    method: 'POST', headers: { apikey: IMAGE_KEY, Authorization: 'Bearer ' + SESSION.token, 'x-main-apikey': KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || 'Old photo cleanup failed.');
  return result;
}
async function registerPushToken() {
  if (!Notif || !Dev || !Dev.isDevice || !SESSION || !SESSION.uid) return;

  if (Platform.OS === 'android') {
  // Versioned channels are required because Android locks sound/vibration
  // settings after a channel is first created on the device.
  await Notif.setNotificationChannelAsync('default_v3', {
    name: 'NearKart Notifications',
    importance: Notif.AndroidImportance.MAX,
    vibrationPattern: [0, 250, 150, 250],
    sound: 'nearkart_notification.mp3',
    enableVibrate: true,
  });

  await Notif.setNotificationChannelAsync('orders_v3', {
    name: 'NearKart Order Alerts',
    importance: Notif.AndroidImportance.MAX,
    vibrationPattern: [0, 350, 150, 350],
    sound: 'nearkart_notification.mp3',
    enableVibrate: true,
    description: 'New orders and order updates from NearKart',
  });

  await Notif.setNotificationChannelAsync('offers_v3', {
    name: 'NearKart Offers',
    importance: Notif.AndroidImportance.DEFAULT,
    vibrationPattern: [0, 180, 120, 180],
    sound: 'nearkart_notification.mp3',
    enableVibrate: true,
    description: 'Nearby shops and special offers',
  });
}

  // Register interactive push actions before tokens are used by the server.
  await Notif.setNotificationCategoryAsync('NK_SELLER_ORDER', [
    { identifier: 'OPEN_ORDER', buttonTitle: 'Open Order', options: { opensAppToForeground: true } },
  ]);
  await Notif.setNotificationCategoryAsync('NK_BUYER_ORDER', [
    { identifier: 'TRACK_ORDER', buttonTitle: 'Track Order', options: { opensAppToForeground: true } },
  ]);
  await Notif.setNotificationCategoryAsync('NK_DEAL', [
    { identifier: 'VIEW_DEAL', buttonTitle: 'View Deal', options: { opensAppToForeground: true } },
  ]);

  let permission = await Notif.getPermissionsAsync();

  if (permission.status !== 'granted') {
    permission = await Notif.requestPermissionsAsync();
  }

  if (permission.status !== 'granted') return;

  const result = await Notif.getExpoPushTokenAsync({
    projectId: '3744b922-34e1-4087-841c-999a2d5549a2',
  });

  await rpc('register_push_token', {
    p_token: result.data,
    p_platform: Platform.OS,
    p_device_name: 'NearKart Android',
  });
}

// true when the database function / schema is simply not there
const isMissingFn = (e) => !!e && (e.status === 404 || e.code === 'PGRST202' ||
  /could not find the function|schema cache/i.test(String(e.message || '')));

// ---------- SHOPS: only through RPC functions (never REST on the shops table) ----------
const SHOP_RPC = {
  list: 'get_public_shops',     // ()                                   -> all public shops (json array)
  mine: 'get_my_shop',          // ()                                   -> the signed-in owner's shop (json)
  create: 'register_my_shop',   // (p_name, p_owner_name, p_phone, p_area, p_category, p_photo_url) -> shop (json)
  update: 'update_my_shop',     // (p_shop_id, p_is_open, p_offer, p_update_offer, p_offer_end_date, p_update_offer_end_date) -> shop (json)
};
async function shopRpc(kind, body) {
  try {
    return await rpc(SHOP_RPC[kind], body);
  } catch (e) {
    if (isMissingFn(e)) {
      const m = new Error('Database function "' + SHOP_RPC[kind] + '" is missing. Run shops_rpc_migration.sql in the Supabase SQL editor.');
      m.missingRpc = true;
      throw m;
    }
    throw e;
  }
}
// new RPCs of this version: friendly message when the SQL at the top of App.js was not run yet
async function newRpc(name, body) {
  try {
    return await rpc(name, body);
  } catch (e) {
    if (isMissingFn(e)) {
      const m = new Error('Database function "' + name + '" is missing. Run the new SQL given at the top of App.js in the Supabase SQL editor.');
      m.missingRpc = true;
      throw m;
    }
    throw e;
  }
}
// Khata RPC helper: takes one of the [name, params] pairs from the KHATA block
const kRpc = (pair) => newRpc(pair[0], pair[1]);
// products no longer embed shops(name); the shop name is joined here from the shop list
function withShopNames(ps, shopList) {
  const m = {};
  (shopList || []).forEach((x) => { m[x.id] = x.name; });
  return (ps || []).map((p) => ({ ...p, shops: m[p.shop_id] !== undefined ? { name: m[p.shop_id] } : null }));
}

// ---------- PROFILES / SELLER ROLE ----------
// The role (buyer / seller) is ALWAYS read from the database row of the signed-in user.
async function fetchProfileRow(uid) {
  const cols = ['id', 'user_id'];
  for (let i = 0; i < cols.length; i++) {
    try {
      const r = await api('/rest/v1/profiles?' + cols[i] + '=eq.' + uid + '&select=*');
      if (r && r[0]) return r[0];
    } catch (e) { if (e.network) throw e; }
  }
  return null;
}
// Creates / updates the seller row in "profiles" with role = seller. Needs a real session.
// Never touches update_my_profile (that function writes role 'buyer').
async function ensureSellerProfile(uid, d) {
  const email = (d && d.email) || (SESSION && SESSION.email) || '';
  const fallbackName = String(email).split('@')[0] || 'Seller';
  const name = ((d && d.name) || '').trim();
  const phone = ((d && d.phone) || '').trim();
  const area = ((d && d.area) || '').trim();
  const address = ((d && d.address) || '').trim();
  try {
    await rpc('ensure_seller_profile', {
      p_name: name || fallbackName, p_phone: phone || null, p_area: area || null, p_address: address || null,
    });
    return;
  } catch (e) {
    if (!isMissingFn(e)) throw e;
  }
  // fallback (ensure_seller_profile SQL not installed): REST upsert of the user's own row
  const existing = await fetchProfileRow(uid);
  const row = { id: uid, role: 'seller' };
  if (name || !(existing && existing.name)) row.name = name || fallbackName;
  if (phone) row.phone = phone;
  if (area) row.area = area;
  if (address) row.address = address;
  try {
    await api('/rest/v1/profiles?on_conflict=id', {
      method: 'POST', prefer: 'resolution=merge-duplicates,return=minimal', body: row,
    });
  } catch (e) {
    if (e.network) throw e;
    if (e.code === '42501' || e.status === 401 || e.status === 403 || /row-level security|permission denied/i.test(String(e.message || ''))) {
      throw new Error('Seller profile could not be saved (database permission). Run the ensure_seller_profile SQL, then try again.');
    }
    throw e;
  }
}

// user friendly error text (database messages are still shown, never swallowed)
function errMsg(e) {
  if (!e) return 'Something went wrong';
  if (e.network) return e.message;
  const m = String(e.message || e);
  if (e.code === '23505' || /duplicate key value violates unique constraint|profiles_phone_key/i.test(m)) {
    if (/profiles_phone_key|phone/i.test(m)) return 'This phone number is already linked to another NearKart account. Please log in with that account, or use a different phone number.';
    return 'This information is already registered. Please check the details and try again.';
  }
  if (/invalid login credentials/i.test(m)) return 'Wrong email or password.';
  if (/already registered|already exists|user already/i.test(m)) return 'This email is already registered. Please log in.';
  if (/email not confirmed/i.test(m)) return 'Please confirm your email first, then log in.';
  if (/rate limit|too many requests|security purposes/i.test(m)) return 'Too many attempts. Please wait a minute and try again.';
  if (/password should be|weak password/i.test(m)) return m;
  if (/jwt|not authenticated|not logged in/i.test(m)) return 'Session expired. Please log in again.';
  if (/could not find the function .*(get_shop_payment|update_my_payment|submit_order_utr|get_order_payment|verify_order_payment)/i.test(m)) return 'Payment database functions are missing. Run the payment SQL in the Supabase SQL editor.';
  if (/insufficient|not enough stock|out of stock|stock/i.test(m) && !/version/i.test(m)) return m;
  if (e.code === '42501' || /permission denied|row-level security|not allowed|not authorized/i.test(m)) return 'You are not allowed to do this. (' + m + ')';
  return m;
}
const isConflict = (e) => !!e && (e.status === 409 || /version|conflict|stale|concurrent/i.test(String(e.message || '')));

// ORDER-only message: used ONLY where an order is placed (place_order). Never used for login / signup.
function orderErrMsg(e) {
  if (e && !e.network && (e.code === '23505' || /duplicate key|already (placed|submitted)/i.test(String(e.message || '')))) {
    return 'This order was already submitted. Please check My Orders.';
  }
  return errMsg(e);
}
// AUTH-only message: used ONLY by login / signup. A database "duplicate key" here is about the ACCOUNT, not an order.
function authErrMsg(e) {
  if (!e) return 'Something went wrong';
  if (e.network) return e.message;
  const m = String(e.message || e);
  if (e.code === '23505' || /duplicate key|unique constraint/i.test(m)) {
    return 'This account already exists (or its profile already exists). Please log in. If login fails, ask the admin to check the profile trigger in Supabase. (' + m + ')';
  }
  if (/database error saving new user/i.test(m)) {
    return 'Account could not be created because of a database setup problem (Supabase trigger on new users). Details: ' + m;
  }
  return errMsg(e);
}

// ======================================================================
// HELPERS
// ======================================================================
const num = (n) => String(Math.round(n * 1000) / 1000);
const money = (n) => '₹' + (Math.round(n * 100) / 100);
const isMeasure = (u) => u === 'kg' || u === 'litre';
function qtyLabel(q, u) {
  if (u === 'kg') return q < 1 ? Math.round(q * 1000) + ' g' : num(q) + ' kg';
  if (u === 'litre') return q < 1 ? Math.round(q * 1000) + ' ml' : num(q) + ' L';
  return num(q) + (u === 'pack' ? ' pack' : ' pc');
}
const unitLabel = (u) => (u === 'litre' ? 'L' : u === 'piece' ? 'pc' : u);
const shortId = (id) => '#NK' + String(id).replace(/-/g, '').slice(-4).toUpperCase();
const orderNo = (o) => (o && o.order_number ? '#' + o.order_number : shortId(o.id));
const minsLeft = (t) => Math.max(0, 10 - Math.floor((Date.now() - new Date(t).getTime()) / 60000));
const categoryIconName = (name) => {
  const n = String(name || '').toLowerCase().trim().replace(/[_&]+/g, ' ').replace(/[\s]+/g, '-').replace(/-+/g, '-');
  const icons = {
    grocery: 'basket-outline',
    groceries: 'basket-outline',
    dairy: 'water-outline',
    milk: 'water-outline',
    beverage: 'cafe-outline',
    beverages: 'cafe-outline',
    drinks: 'cafe-outline',
    'cold-drinks': 'cafe-outline',
    juice: 'nutrition-outline',
    'tea-coffee': 'cafe-outline',
    water: 'water-outline',
    sabzi: 'leaf-outline',
    vegetables: 'leaf-outline',
    vegetable: 'leaf-outline',
    phal: 'nutrition-outline',
    fruits: 'nutrition-outline',
    fruit: 'nutrition-outline',
    'chicken-fish': 'fish-outline',
    fish: 'fish-outline',
    meat: 'restaurant-outline',
    bakery: 'pizza-outline',
    cakes: 'cake-outline',
    dryfruits: 'nutrition-outline',
    masale: 'flask-outline',
    spices: 'flask-outline',
    medical: 'medkit-outline',
    pharmacy: 'medkit-outline',
    medicine: 'medkit-outline',
    home: 'home-outline',
    'home-decor': 'home-outline',
    beauty: 'color-palette-outline',
    cosmetics: 'color-palette-outline',
    fashion: 'shirt-outline',
    clothing: 'shirt-outline',
    stationerybooks: 'book-outline',
    stationery: 'book-outline',
    books: 'book-outline',
    electronics: 'phone-portrait-outline',
    mobile: 'phone-portrait-outline',
    'hardware-tools': 'hammer-outline',
    hardware: 'hammer-outline',
    tools: 'hammer-outline',
    'pooja-samagri': 'flame-outline',
    pooja: 'flame-outline',
    'toys-baby': 'balloon-outline',
    toys: 'balloon-outline',
    baby: 'happy-outline',
    jewellery: 'diamond-outline',
    jewelry: 'diamond-outline',
    'pet-supplies': 'paw-outline',
    pets: 'paw-outline',
    'auto-bike': 'bicycle-outline',
    automobile: 'car-outline',
    bike: 'bicycle-outline',
  };
  if (icons[n]) return icons[n];
  const words = n.split('-');
  const matched = words.map((word) => icons[word]).find(Boolean);
  return matched || 'apps-outline';
};
const normalizeCategoryName = (value) => {
  const raw = String(value || '').trim();
  const n = raw.toLowerCase().replace(/[_\s]+/g, ' ').trim();
  const aliases = {
    'sabzi (fresh veg market)': 'Sabzi',
    'dudh-dairy': 'Dairy',
    'dry fruits': 'Dryfruits',
    'personal care': 'Beauty',
    'home care': 'Home',
    'home wear': 'Home',
    'mobile & accessories': 'Electronics',
    'atta': 'Grocery',
    'rice & dal': 'Grocery',
    'atta, rice & dal': 'Grocery',
    'food': 'Grocery',
    'snacks': 'Grocery',
    'beverages': 'Grocery',
    'oil & ghee': 'Grocery',
    'masala': 'Masale',
    'chicken-fish': 'Chicken-Fish',
  };
  return aliases[n] || raw;
};
const catMeta = (k) => CATS.find((c) => c.k === k) || { ic: categoryIconName(k), bg: '#e3ecff' };
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function hm(d) {
  let h = d.getHours(); const ap = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12;
  return h + ':' + String(d.getMinutes()).padStart(2, '0') + ' ' + ap;
}
const dayLabel = (d) => (d.toDateString() === new Date().toDateString() ? 'Today' : d.getDate() + ' ' + MON[d.getMonth()]);
const when = (t) => { const d = new Date(t); return dayLabel(d) + ', ' + hm(d); };
function estWindow(t) {
  const a = new Date(new Date(t).getTime() + 60 * 60000), b = new Date(new Date(t).getTime() + 120 * 60000);
  return dayLabel(a) + ', ' + hm(a) + ' - ' + hm(b);
}
const callPhone = (p) => { if (p) Linking.openURL('tel:' + p).catch(() => {}); };
const openMap = (a) => { if (a) Linking.openURL('https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(a)).catch(() => {}); };
const openMail = (a) => { if (a) Linking.openURL('mailto:' + a + '?subject=' + encodeURIComponent('NearKart Support')).catch(() => {
  Alert.alert('Email', 'Please write to ' + a);
}); };

// ---------- UPI helpers ----------
const UPI_RE = /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/;
const isUtr = (v) => /^\d{12}$/.test(String(v || '').trim());
const isPaid = (st) => /^(verified|paid|confirmed|success)/i.test(String(st || ''));
const isRejectedPay = (st) => /^(rejected|failed|not_received)/i.test(String(st || ''));
function openUpi(upi, name, amount) {
  const link = 'upi://pay?pa=' + upi + '&pn=' + encodeURIComponent(name || 'NearKart Shop') +
    '&am=' + Number(amount).toFixed(2) + '&cu=INR';
  Linking.openURL(link).catch(() => {
    Alert.alert('UPI', 'No UPI app was found on this phone. Please scan the QR code or pay to the UPI ID manually.');
  });
}

// RPC result helpers (RPCs may return an array, or an object wrapping the array)
function unwrapList(r) {
  if (Array.isArray(r)) return r;
  if (r && typeof r === 'object') {
    if (Array.isArray(r.orders)) return r.orders;
    if (Array.isArray(r.products)) return r.products;
    if (Array.isArray(r.data)) return r.data;
    if (Array.isArray(r.items)) return r.items;
    if (Array.isArray(r.rows)) return r.rows;
  }
  return [];
}
// database order row -> shape used by the UI
function normOrder(o) {
  const raw0 = o.order_items || o.items || [];
  const items = (Array.isArray(raw0) ? raw0 : []).map((i, n) => ({ ...i, id: i.id !== undefined && i.id !== null ? i.id : String(i.product_id || 'x') + '-' + n }));
  const shops = o.shops || (o.shop_name || o.shop_phone ? { name: o.shop_name || '', phone: o.shop_phone || '' } : null);
  return {
    ...o,
    status: stUI(o.status),
    order_items: items,
    shops,
    customer_name: o.customer_name || o.name || '',
    phone: o.customer_phone || o.phone || '',
    address: o.customer_address || o.address || '',
    total: Number(o.total_amount ?? o.total ?? 0),
    pickup: /pick/i.test(String(o.delivery_type || '')),
    pay: /upi/i.test(String(o.payment_method || '')) ? 'upi' : /khata/i.test(String(o.payment_method || '')) ? 'khata' : 'cod',
  };
}
const payText = (o) => (o.pay === 'upi'
  ? 'UPI · ' + (o.payment_status ? String(o.payment_status).replace(/_/g, ' ') : 'pending shop verification')
  : o.pay === 'khata' ? 'Khata (Udhaar) · added to due' : 'Cash on Delivery');

// UTR number + payment status of one UPI order (loaded with get_order_payment, falls back to the order row)
function useOrderPay(o) {
  const [info, setInfo] = useState(null);
  const [tick, setTick] = useState(0);
  const oid = o ? o.id : null;
  const isUpi = !!(o && o.pay === 'upi');
  useEffect(() => {
    if (!isUpi || !oid) { setInfo(null); return undefined; }
    let dead = false;
    rpc('get_order_payment', { p_order: oid })
      .then((r) => {
        const x = Array.isArray(r) ? r[0] : r;
        if (!dead && x && typeof x === 'object') setInfo(x);
      })
      .catch(() => {});
    return () => { dead = true; };
  }, [oid, isUpi, tick, o ? o.payment_status : '']);
  const utr = (info && info.utr_number) || (o && o.utr_number) || '';
  const status = (info && info.payment_status) || (o && o.payment_status) || '';
  return [{ utr: String(utr || ''), status: String(status || '') }, () => setTick((t) => t + 1)];
}

// ---------- REVIEWS / FEEDBACK ----------
// all reviews of one shop (public)
function useShopReviews(shopId, tick) {
  const [st, setSt] = useState({ list: [], loading: true, err: '' });
  useEffect(() => {
    if (!shopId) return undefined;
    let dead = false;
    setSt((p) => ({ ...p, loading: true }));
    rpc('get_shop_reviews', { p_shop_id: shopId })
      .then((r) => { if (!dead) setSt({ list: unwrapList(r), loading: false, err: '' }); })
      .catch((e) => { if (!dead) setSt({ list: [], loading: false, err: isMissingFn(e) ? '' : errMsg(e) }); });
    return () => { dead = true; };
  }, [shopId, tick]);
  return st;
}
// reviews written by the logged-in buyer: { [order_id]: {rating, comment} }
function useMyReviews(session) {
  const [m, setM] = useState({});
  const load = useCallback(() => {
    if (!session) { setM({}); return; }
    rpc('get_my_reviews')
      .then((r) => { const o = {}; unwrapList(r).forEach((x) => { o[x.order_id] = x; }); setM(o); })
      .catch(() => {});
  }, [session]);
  useEffect(() => { load(); }, [load]);
  return [m, load, (id, rv) => setM((p) => ({ ...p, [id]: rv }))];
}
const avgRating = (list) => (list.length ? Math.round((list.reduce((t, r) => t + Number(r.rating || 0), 0) / list.length) * 10) / 10 : 0);

// ======================================================================
// SEARCH: English / Hindi / Odia names and common transliterations
// (used only for search + suggestions - sellers can add ANY product)
// ======================================================================
const ALIASES = [
  ['onion', 'piyaj', 'piaj', 'pyaz', 'pyaaz', 'pyaj', 'pyaja', 'kanda', 'प्याज', 'पियाज', 'ପିଆଜ'],
  ['potato', 'aloo', 'alu', 'aaloo', 'batata', 'आलू', 'ଆଳୁ'],
  ['tomato', 'tamatar', 'tomatar', 'tamata', 'टमाटर', 'ଟମାଟୋ', 'ଟମାଟର'],
  ['milk', 'dudh', 'doodh', 'dood', 'दूध', 'ଦୁଧ'],
  ['rice', 'chawal', 'chaul', 'chaula', 'चावल', 'ଚାଉଳ'],
  ['atta', 'aata', 'wheat flour', 'gehu', 'gehun', 'आटा', 'गेहूं', 'ଆଟା'],
  ['dal', 'daal', 'dhal', 'lentil', 'dali', 'दाल', 'ଡାଲି'],
  ['oil', 'tel', 'tail', 'तेल', 'ତେଲ'],
  ['ghee', 'ghi', 'घी', 'ଘିଅ'],
  ['sugar', 'chini', 'cheeni', 'shakkar', 'चीनी', 'शक्कर', 'ଚିନି'],
  ['salt', 'namak', 'nun', 'नमक', 'ଲୁଣ'],
  ['banana', 'kela', 'kadali', 'केला', 'କଦଳୀ'],
  ['apple', 'seb', 'seu', 'सेब', 'ସେଉ'],
  ['mango', 'aam', 'amba', 'आम', 'ଆମ୍ବ'],
  ['egg', 'anda', 'ande', 'anda', 'अंडा', 'ଅଣ୍ଡା'],
  ['bread', 'pav', 'ब्रेड', 'पाव'],
  ['paneer', 'cottage cheese', 'पनीर', 'ପନୀର'],
  ['curd', 'dahi', 'dahee', 'yogurt', 'दही', 'ଦହି'],
  ['tea', 'chai', 'chay', 'चाय', 'ଚା'],
  ['soap', 'sabun', 'sabon', 'साबुन', 'ସାବୁନ'],
  ['chilli', 'mirch', 'mirchi', 'lanka', 'मिर्च', 'ଲଙ୍କା'],
  ['garlic', 'lahsun', 'lasun', 'rasun', 'लहसुन', 'ରସୁଣ'],
  ['ginger', 'adrak', 'ada', 'अदरक', 'ଅଦା'],
  ['cauliflower', 'phulkopi', 'phoolgobhi', 'gobi', 'फूलगोभी', 'ଫୁଲକୋବି'],
  ['cabbage', 'patta gobi', 'bandhakopi', 'पत्तागोभी', 'ବନ୍ଧାକୋବି'],
  ['brinjal', 'baingan', 'begun', 'eggplant', 'बैंगन', 'ବାଇଗଣ'],
  ['okra', 'bhindi', 'ladyfinger', 'भिंडी', 'ଭେଣ୍ଡି'],
  ['peas', 'matar', 'मटर', 'ମଟର'],
  ['lemon', 'nimbu', 'nibu', 'नींबू', 'ଲେମ୍ବୁ'],
  ['coriander', 'dhania', 'dhaniya', 'धनिया', 'ଧନିଆ'],
  ['biscuit', 'biskut', 'biscuits', 'बिस्किट'],
  ['vegetables', 'sabzi', 'sabji', 'sabzee', 'सब्ज़ी', 'सब्जी', 'ପନିପରିବା'],
  ['fruits', 'phal', 'fal', 'फल', 'ଫଳ'],
  ['grocery', 'kirana', 'किराना', 'ମୁଦିଖାନା'],
  ['medicine', 'dawai', 'dawa', 'दवा', 'ଔଷଧ'],
];
function termsFor(tok) {
  const ql = String(tok || '').trim().toLowerCase();
  if (!ql) return [];
  const set = {};
  set[ql] = 1;
  ALIASES.forEach((g) => {
    const hit = g.some((a) => a === ql || (ql.length >= 3 && a.length > ql.length && a.indexOf(ql) === 0));
    if (hit) g.forEach((a) => { set[a] = 1; });
  });
  return Object.keys(set);
}
// every word of the query must match the text (directly or through an alias)
function matchText(text, q) {
  const t = String(text || '').toLowerCase();
  const toks = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!toks.length) return true;
  return toks.every((tk) => termsFor(tk).some((x) => t.indexOf(x) >= 0));
}
function dedupeById(list) {
  const seen = {};
  return list.filter((p) => { if (!p || seen[p.id]) return false; seen[p.id] = 1; return true; });
}
const inStock = (p) => p && p.has_active_variants ? Number(p.variant_stock_total) > 0 : Number(p && p.online_qty) > 0;
async function withVariantInventory(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return list;
  const ids = list.map(p => p.id).filter(Boolean);
  if (!ids.length) return list;
  try {
    const variants = await api('/rest/v1/product_variants?product_id=in.(' + ids.join(',') + ')&active=eq.true&select=id,product_id,variant_label,attributes,unit,price,original_price,online_qty,active');
    return list.map(p => {
      const own = (variants || []).filter(v => String(v.product_id) === String(p.id));
      const available = own.filter(v => v.active !== false && Number(v.online_qty) > 0);
      return { ...p, variants: own, has_active_variants: own.length > 0, variant_stock_total: own.reduce((n,v) => n + Number(v.online_qty || 0), 0),
        variant_min_price: available.length ? Math.min(...available.map(v => Number(v.price))) : null };
    });
  } catch (e) { return list; }
}
const productDiscountPercent = (p) => { const price = Number(p && p.price || 0); const original = Number(p && p.original_price || 0); if (original > price && price > 0) return Math.max(1, Math.round((original - price) / original * 100)); return Math.max(0, Math.round(Number(p && p.discount_percent || 0))); };
const isProductDealLive = (p) => productDiscountPercent(p) > 0 && (!p.offer_expires_at || new Date(String(p.offer_expires_at).slice(0, 10) + 'T23:59:59') >= new Date());
// a shop offer is live until its end date (no end date = always live)
const isOfferLive = (x) => !!(x && x.offer) &&
  (!x.offer_end_date || new Date(String(x.offer_end_date).slice(0, 10) + 'T23:59:59') >= new Date());
// Read the numeric percentage from a shop's offer text (e.g. "50% OFF" or "50").
const shopOfferPercent = (shop) => {
  const raw = String(shop && shop.offer || '');
  const match = raw.match(/(\d+(?:\.\d+)?)\s*%/);
  if (match) return Number(match[1]);
  const fallback = Number(raw.replace(/[^\d.]/g, ''));
  return Number.isFinite(fallback) && fallback > 0 && fallback <= 100 ? fallback : 0;
};
function hasValidGps(loc) {
  if (!loc || loc.lat === null || loc.lat === undefined || loc.lat === '' ||
      loc.lng === null || loc.lng === undefined || loc.lng === '') return false;
  const lat = Number(loc.lat), lng = Number(loc.lng);
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}
function shopDistanceKm(shop, loc) {
  if (!shop || !hasValidGps(loc) ||
      shop.latitude == null || shop.longitude == null || shop.latitude === '' || shop.longitude === '' ||
      !hasValidGps({ lat: shop.latitude, lng: shop.longitude })) return null;
  const rad = (v) => v * Math.PI / 180;
  const dLat = rad(Number(shop.latitude) - Number(loc.lat));
  const dLng = rad(Number(shop.longitude) - Number(loc.lng));
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(Number(loc.lat))) * Math.cos(rad(Number(shop.latitude))) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
function shopsWithBuyerDistance(shops, loc) {
  const hasGps = hasValidGps(loc);
  return (shops || []).map((x) => ({
    ...x,
    _distanceKm: hasGps ? shopDistanceKm(x, loc) : null,
  })).sort((a, b) => {
    if (a._distanceKm == null) return 1;
    if (b._distanceKm == null) return -1;
    return a._distanceKm - b._distanceKm;
  });
}
function shopDeliveryAvailable(shop, loc) {
  const distance = shop && shop._distanceKm != null ? Number(shop._distanceKm) : shopDistanceKm(shop, loc);
  return !!(shop && shop.delivery_enabled !== false && distance !== null && Number.isFinite(distance));
}
function shopIsNearby(shop, loc) { return shopDeliveryAvailable(shop, loc); }
// Uses the existing buyer-to-shop distance value; does not calculate or modify distance.
function shopInsideDeliveryRadius(shop, loc) {
  const distance = shop && shop._distanceKm != null ? Number(shop._distanceKm) : shopDistanceKm(shop, loc);
  const radius = Number(shop && shop.delivery_radius_km);
  return !!(shop && shop.delivery_enabled !== false && Number.isFinite(distance) && Number.isFinite(radius) && radius > 0 && distance <= radius);
}
function shopDeliveryLabel(shop, loc) {
  if (!shop || shop.latitude == null || shop.longitude == null) return 'GPS not set';
  const distance = shop._distanceKm != null ? Number(shop._distanceKm) : shopDistanceKm(shop, loc);
  if (distance === null || !Number.isFinite(distance)) return 'Set location';
  return shopDeliveryAvailable(shop, loc) ? 'Delivery available' : 'Pickup available';
}
// Shop visibility is independent of a seller's delivery radius.
// All approved shops remain discoverable; GPS only sorts them by distance.
// Delivery radius is checked separately at checkout.
function shopsForBuyerLocation(shops, loc) {
  return shopsWithBuyerDistance(shops, loc);
}
const EXTRA_DELIVERY_FEE_PER_KM = 10;
function extraDeliveryFeeForKm(km) {
  return Math.max(0, Math.ceil(Math.max(0, Number(km) - 5) - 0.000001)) * EXTRA_DELIVERY_FEE_PER_KM;
}
function deliveryBaseFeeForAddress(shop, fees, address) {
  const normalizedAddress = String(address || '').toLowerCase().trim().replace(/\s+/g, ' ');
  const match = (fees || []).filter((x) => x && x.area && normalizedAddress.includes(String(x.area).toLowerCase().trim().replace(/\s+/g, ' ')))
    .sort((a, b) => String(b.area).trim().length - String(a.area).trim().length)[0];
  if (match) {
    const now = new Date();
    const minutes = now.getHours() * 60 + now.getMinutes();
    const key = minutes < 12 * 60 ? 'morning_fee' : minutes < 18 * 60 ? 'afternoon_fee' : 'evening_fee';
    const fee = Number(match[key] != null ? match[key] : (match.fee != null ? match.fee : 0));
    return Number.isFinite(fee) ? Math.max(0, fee) : 0;
  }
  const fallback = Number(shop && shop.delivery_charge != null ? shop.delivery_charge : 0);
  return Number.isFinite(fallback) ? Math.max(0, fallback) : 0;
}
function deliveryFeeForLocation(shop, fees, address, loc) {
  const km = shopDistanceKm(shop, loc);
  if (km === null || !Number.isFinite(km)) return null;
  return deliveryBaseFeeForAddress(shop, fees, address) + extraDeliveryFeeForKm(km);
}
// ======================================================================
// SMALL UI PARTS
// ======================================================================
function Btn({ t, onPress, kind, disabled, small, style, textColor }) {
  const pressScale = useRef(new Animated.Value(1)).current;
  const pressIn = () => Animated.spring(pressScale, { toValue: 0.965, useNativeDriver: true, speed: 28, bounciness: 4 }).start();
  const pressOut = () => Animated.spring(pressScale, { toValue: 1, useNativeDriver: true, speed: 24, bounciness: 5 }).start();
  return (
    <Animated.View style={{ transform: [{ scale: pressScale }] }}>
      <TouchableOpacity
        disabled={disabled}
        onPress={onPress}
        onPressIn={pressIn}
        onPressOut={pressOut}
        activeOpacity={0.9}
        style={[s.btn, small && s.btnS, kind === 'o' && s.btnO,
          kind === 'g' && { backgroundColor: GREEN }, kind === 'r' && s.btnR,
          kind === 'w' && { backgroundColor: SURFACE },
          kind === 'x' && { backgroundColor: '#334b6b' }, disabled && { opacity: 0.5 }, style]}
      >
        <Text
          style={[s.btnT, kind === 'o' && { color: '#72e4f3' }, kind === 'r' && { color: RED },
            kind === 'w' && { color: INK },
            kind === 'x' && { color: MUTE }, textColor && { color: textColor }]}>{t}</Text>
      </TouchableOpacity>
    </Animated.View>
  );
}
function Field({ label, ...p }) {
  return (
    <View style={{ marginBottom: 10 }}>
      <Text style={s.label}>{label}</Text>
      <TextInput style={s.input} placeholderTextColor="#9aa3b2" autoCapitalize="none" {...p} />
    </View>
  );
}
function Chip({ t, on, onPress, color, disabled }) {
  const str = String(t == null ? '' : t);
  const m = str.match(/^(\S+)\s+([\s\S]+)$/);
  const hasEmoji = !!m && /[^\x00-\x7F]/.test(m[1]);
  const emoji = hasEmoji ? m[1] : '';
  const label = trs(hasEmoji ? m[2] : str);
  const fg = on ? '#fff' : INK;
  return (
    <TouchableOpacity
      disabled={disabled}
      onPress={onPress}
      style={[s.chip, on && s.chipOn, on && color && { backgroundColor: color, borderColor: color },
        { flexDirection: 'row', alignItems: 'center' }, disabled && { opacity: 0.45 }]}
    >
      {!!emoji && <RNText style={{ fontSize: 15, marginRight: 6, color: fg }}>{emoji}</RNText>}
      <RNText style={{ color: fg, fontWeight: '700', fontSize: 13 }}>{label}</RNText>
    </TouchableOpacity>
  );
}
function Tag({ t, kind, sm }) {
  const c = { g: ['rgba(0,201,154,0.16)', '#55e3bf'], y: ['rgba(255,209,102,0.16)', GOLD], r: ['rgba(255,100,124,0.16)', '#ff9aa9'], b: ['rgba(32,197,223,0.16)', '#72e4f3'], p: ['rgba(146,119,255,0.16)', '#b7a8ff'] }[kind || 'g'];
  return <Text style={[s.tag, sm && s.tagS, { backgroundColor: c[0], color: c[1], borderWidth: 1, borderColor: c[1] }]}>{t}</Text>;
}
function Msg({ t, ok }) {
  if (!t) return null;
  const tone = ok ? GREEN : RED;
  return (
    <View style={[s.msg, { backgroundColor: ok ? 'rgba(0,201,154,0.14)' : 'rgba(255,100,124,0.14)', borderWidth: 1, borderColor: tone }]}>
      <Text style={{ color: ok ? '#7ff0cf' : '#ff9aa9' }}>{t}</Text>
    </View>
  );
}
function Photo({ url, name, size = 56, round }) {
  const [bad, setBad] = useState(false);
  useEffect(() => { setBad(false); }, [url]);
  const st = { width: size, height: size, borderRadius: round ? size / 2 : 14,
    backgroundColor: SURFACE, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' };
  if (url && !bad) return <Image source={{ uri: url }} style={st} onError={() => setBad(true)} />;
  return (
    <View style={st}>
      <RNText
        style={{ color: BLUE, fontWeight: '800', fontSize: size / 2.4 }}>{(name || '?')[0].toUpperCase()}</RNText>
    </View>
  );
}
// QR code picture (data: URI or http link)
function QrImage({ url, size = 200 }) {
  const [bad, setBad] = useState(false);
  useEffect(() => { setBad(false); }, [url]);
  if (!url || bad) {
    return (
      <View style={{ width: size, height: size, borderRadius: 14, backgroundColor: SURFACE, borderWidth: 1, borderColor: LINE,
        alignItems: 'center', justifyContent: 'center' }}>
        <RNText style={s.sub}>QR not available</RNText>
      </View>
    );
  }
  return (
    <Image source={{ uri: url }} resizeMode="contain" onError={() => setBad(true)}
      style={{ width: size, height: size, borderRadius: 14, backgroundColor: SURFACE }} />
  );
}
// star rating (tap to choose when onChange is given)
function Stars({ v, onChange, size = 22 }) {
  return (
    <View style={{ flexDirection: 'row' }}>
      {[1, 2, 3, 4, 5].map((n) => (
        <TouchableOpacity key={n} disabled={!onChange} onPress={() => onChange && onChange(n)} activeOpacity={0.7}>
          <RNText style={{ fontSize: size, color: n <= Math.round(v) ? GOLD : '#cfd6e4', marginRight: 2 }}>★</RNText>
        </TouchableOpacity>
      ))}
    </View>
  );
}
// One shared safe-area scaffold for every full-screen route. The top spacer keeps
// status-bar content clear while preserving the selected header colour behind it.
// Keep Expo Android edge-to-edge enabled in app.json; these insets handle system bars.
// Bottom inset is enabled on screens without an in-app tab bar; tab bars consume it themselves.
function AppScaffold({ children, backgroundColor = BG, topBackgroundColor, bottomInset = true }) {
  const insets = useSafeAreaInsets();
  return (
    <View style={{ flex: 1, backgroundColor }}>
      <StatusBar barStyle="light-content" backgroundColor="transparent" translucent />
      <View pointerEvents="none" style={{ height: insets.top, backgroundColor: topBackgroundColor || backgroundColor }} />
      <View style={{ flex: 1, minHeight: 0, backgroundColor }}>{children}</View>
      {bottomInset && <View pointerEvents="none" style={{ height: insets.bottom, backgroundColor }} />}
    </View>
  );
}

function Head({ title, sub, onBack, right, color }) {
  return (
    <View style={s.head}>
      <View style={s.rowB}>
        {onBack ? (
          <TouchableOpacity onPress={onBack}>
            <Text style={{ color: '#e6eeff', fontSize: 16 }}>← Back</Text>
          </TouchableOpacity>
        ) : <View />}
        {right}
      </View>
      <Text style={s.headT}>{title}</Text>
      <View style={{ width: 34, height: 3, borderRadius: 2, backgroundColor: color || BLUE, marginTop: 7 }} />
      {!!sub && <Text style={{ color: '#e6eeff', marginTop: 4 }}>{sub}</Text>}
    </View>
  );
}
function Logo({ size = 24 }) {
  return (
    <RNText style={{ color: '#fff', fontSize: size, fontWeight: '800' }}>Near<RNText
      style={{ color: LIME }}>Kart</RNText>
    </RNText>
  );
}
function MenuRow({ ic, bg, title, sub, onPress, danger, last }) {
  const iconName = MENU_ICON_NAMES[ic] || ic || 'grid-outline';
  return (
    <TouchableOpacity onPress={onPress} activeOpacity={0.78} style={[s.mrow, !last && s.mrowLine, { minHeight: 52 }]}>
      <View style={[s.mic, { backgroundColor: 'rgba(32,197,223,0.12)' }]}>
        <Ionicons name={iconName} size={21} color={danger ? RED : BLUE} />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={[s.shopN, { color: '#F3F7FF' }, danger && { color: '#FF8298' }]}>{title}</Text>
        {!!sub && <Text style={[s.sub, { color: '#B7CBE2' }]} numberOfLines={2}>{sub}</Text>}
      </View>
      <RNText style={{ color: danger ? RED : '#9aa3b2', fontSize: 22 }}>›</RNText>
    </TouchableOpacity>
  );
}
// square tile used by the Profile / More pages
const MENU_ICON_NAMES = {
  '📦': 'cube-outline', '♡': 'heart-outline', '🕘': 'time-outline',
  '📒': 'book-outline', '🔔': 'notifications-outline', '📍': 'location-outline',
  '🏠': 'home-outline', '🌐': 'globe-outline', '🎧': 'headset-outline',
  '🔒': 'lock-closed-outline', '🗑️': 'trash-outline', '↪': 'log-out-outline',
  '🏪': 'storefront-outline', '🕒': 'time-outline', '🚚': 'car-outline', '🛵': 'bicycle-outline',
  '💳': 'card-outline', '🗂️': 'grid-outline', '🏷️': 'pricetag-outline',
  '🎉': 'gift-outline', '📈': 'bar-chart-outline', '⭐': 'star-outline',
  '📊': 'stats-chart-outline', '📋': 'clipboard-outline', '➕': 'add-circle-outline',
  '📣': 'megaphone-outline', '💰': 'cash-outline', '🧾': 'receipt-outline',
};
function SkeletonRows({ count = 3, compact = false }) {
  return (
    <View style={{ paddingHorizontal: compact ? 0 : 14, paddingVertical: 8 }}>
      {Array.from({ length: count }, (_, i) => (
        <View key={i} style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, marginBottom: 10, borderRadius: 15, backgroundColor: '#173657', borderWidth: 1, borderColor: '#294768' }}>
          <View style={{ width: compact ? 44 : 58, height: compact ? 44 : 58, borderRadius: 12, backgroundColor: '#294b6b' }} />
          <View style={{ flex: 1, gap: 8 }}>
            <View style={{ height: 12, width: '72%', borderRadius: 6, backgroundColor: '#294b6b' }} />
            <View style={{ height: 9, width: '48%', borderRadius: 5, backgroundColor: '#294b6b' }} />
            <View style={{ height: 8, width: '28%', borderRadius: 5, backgroundColor: '#294b6b' }} />
          </View>
        </View>
      ))}
    </View>
  );
}
function ProfTile({ ic, bg, title, sub, onPress, danger, badge }) {
  return (
    <TouchableOpacity onPress={onPress} activeOpacity={0.85}
      style={[s.tileCard, { borderColor: danger ? '#f6c4d0' : LINE }]}>
      <View style={[s.mic, { backgroundColor: bg, width: 46, height: 46, borderRadius: 14 }]}>
        <Ionicons name={MENU_ICON_NAMES[ic] || ic || "grid-outline"} size={22} color={danger ? RED : BLUE} />
        {!!badge && <View style={s.badge}><RNText style={s.badgeT}>{badge}</RNText></View>}
      </View>
      <Text style={[s.shopN, { color: '#F3F7FF', marginTop: 10, fontSize: 15 }, danger && { color: '#FF8298' }]} numberOfLines={1}>{title}</Text>
      <Text style={[s.sub, { color: '#B7CBE2' }]} numberOfLines={1}>{sub}</Text>
    </TouchableOpacity>
  );
}
// big colourful stat tile
const STAT_ICON_NAMES = { '📦': 'cube-outline', '✅': 'checkmark-circle-outline', '⚠️': 'warning-outline', '⛔': 'close-circle-outline', '🛍️': 'bag-handle-outline', '📋': 'clipboard-outline', '₹': 'cash-outline', '⭐': 'star-outline' };
function StatTile({ ic, v, label }) {
  return (
    <View style={{ width: '48.5%', backgroundColor: '#163452', borderWidth: 1, borderColor: LINE, borderRadius: 18, padding: 14, marginBottom: 10 }}>
      <View style={{ width: 40, height: 40, borderRadius: 12, backgroundColor: 'rgba(32,197,223,0.12)', alignItems: 'center', justifyContent: 'center' }}><Ionicons name={STAT_ICON_NAMES[ic] || 'analytics-outline'} size={23} color={BLUE} /></View>
      <RNText style={{ fontSize: 22, fontWeight: '800', color: '#f3f7ff', marginTop: 6 }}>{v}</RNText>
      <Text style={{ fontSize: 12, color: '#b7cbe2', fontWeight: '600' }}>{label}</Text>
    </View>
  );
}
// photo upload box (shop photo / product photo)
function PhotoPicker({ url, name, size = 90, round, onPick, onRemove, label, busy }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14, marginBottom: 12 }}>
      <TouchableOpacity onPress={onPick} activeOpacity={0.85}>
        <Photo url={url} name={name || '+'} size={size} round={round} />
        <View style={s.camBadge}><RNText style={{ fontSize: 13 }}>📷</RNText></View>
      </TouchableOpacity>
      <View style={{ flex: 1 }}>
        <Btn small kind="o" t={busy ? 'Please wait...' : url ? 'Change photo' : (label || 'Upload photo')} onPress={onPick} disabled={busy} />
        {!!url && !!onRemove && <Btn small kind="r" t="Delete Photo" onPress={() => Alert.alert('Delete photo?', 'Photo URL save ke baad hi Storage cleanup hoga. Shared photo safe rahegi.', [{ text: 'Cancel', style: 'cancel' }, { text: 'Delete Photo', style: 'destructive', onPress: onRemove }])} style={{ marginTop: 6 }} />}
      </View>
    </View>
  );
}
function Sheet({ onClose, children }) {
  return (
    <Modal transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <View style={s.overlay}>
          <TouchableOpacity style={{ flex: 1 }} onPress={onClose} />
          <View style={s.sheet}><View style={s.grab} />{children}</View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
function LangScreen({ onPick, current, onClose }) {
  return (
    <View style={{ flex: 1, backgroundColor: DARK, justifyContent: 'center', padding: 24 }}>
      <View style={{ alignItems: 'center' }}><Logo size={34} /></View>
      <RNText
        style={{ color: '#cfdcf7', textAlign: 'center', marginTop: 24, marginBottom: 18, fontSize: 16,
          lineHeight: 24 }}>Choose your language{'\n'}अपनी भाषा चुनें{'\n'}ଆପଣଙ୍କ ଭାଷା ବାଛନ୍ତୁ</RNText>
      {LANGS.map(([k, n]) => (
        <TouchableOpacity key={k} onPress={() => onPick(k)}
          style={{ backgroundColor: current === k ? '#174c70' : '#122b4d', borderWidth: 1, borderColor: current === k ? BLUE : LINE, borderRadius: 16, padding: 18,
            marginBottom: 12, alignItems: 'center' }}>
          <RNText style={{ fontSize: 20, fontWeight: '800', color: '#f3f7ff' }}>{n}</RNText>
        </TouchableOpacity>
      ))}
      <TouchableOpacity onPress={onClose} style={{ alignItems: 'center', padding: 12 }}>
        <RNText style={{ color: '#cfdcf7', fontSize: 18 }}>✕</RNText>
      </TouchableOpacity>
    </View>
  );
}
function LocSheet({ loc, onClose, onSave }) {
  const [area, setArea] = useState(loc && loc.area ? loc.area : '');
  const [pincode, setPincode] = useState(loc && loc.pincode ? String(loc.pincode) : '');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const detect = async () => {
    setBusy(true); setMsg('');
    try { const found = await detectArea(); setPincode(found.pincode || ''); onSave(found); } catch (e) { setMsg(e.message); }
    setBusy(false);
  };
  return (
    <Sheet onClose={onClose}>
      <Text style={s.h}>Select your location</Text>
      <Btn t={busy ? 'Please wait...' : 'Use my current location'} onPress={detect} disabled={busy} />
      <Msg t={msg} />
      <View style={{ height: 14 }} />
      <Field label="Village / Area" value={area} onChangeText={setArea} autoCapitalize="words" />
      <Field label="6-digit PIN Code" value={pincode} onChangeText={(v) => setPincode(v.replace(/\D/g, '').slice(0, 6))} keyboardType="number-pad" maxLength={6} />
      <Btn kind="o" t="Save" onPress={() => { if (!area.trim() || !/^\d{6}$/.test(pincode)) { setMsg('Enter area and valid 6-digit PIN Code'); return; } const sameLocation = !!(loc && area.trim() === String(loc.area || '').trim() && pincode === String(loc.pincode || ''));
    onSave({ ...(sameLocation ? loc : {}), area: area.trim(), pincode, full: sameLocation && loc.full ? loc.full : '' }); }} />
    </Sheet>
  );
}

// Soft green -> blue gradient (no extra package needed)
function GradientBox({ children, style, from, to }) {
  const A = from || [168, 230, 176], B = to || [158, 206, 232];
  const N = 20;
  const strips = [];
  for (let i = 0; i < N; i++) {
    const f = i / (N - 1);
    const c = A.map((v, k) => Math.round(v + (B[k] - v) * f));
    strips.push(<View key={i} style={{ flex: 1, backgroundColor: 'rgb(' + c.join(',') + ')' }} />);
  }
  return (
    <View style={[{ overflow: 'hidden' }, style]}>
      <View style={[StyleSheet.absoluteFill, { flexDirection: 'row' }]}>{strips}</View>
      {children}
    </View>
  );
}


function PrivacyPolicyPage({ onBack, color }) {
  const section = (heading, body) => (
    <View style={{ marginBottom: 18 }}>
      <Text style={{ color: INK, fontSize: 15, fontWeight: '800', marginBottom: 6 }}>{heading}</Text>
      <Text style={{ color: MUTE, fontSize: 13, lineHeight: 21 }}>{body}</Text>
    </View>
  );
  return (
    <ScrollView style={{ flex: 1, backgroundColor: BG }} contentContainerStyle={{ paddingBottom: 28 }}>
      <View style={[s.head, { backgroundColor: color || BLUE, paddingBottom: 26 }]}>
        <TouchableOpacity onPress={onBack} activeOpacity={0.8}>
          <Text style={{ color: '#e6eeff', fontSize: 16 }}>← Back</Text>
        </TouchableOpacity>
        <Text style={s.headT}>Privacy Policy</Text>
        <Text style={{ color: '#e6eeff', marginTop: 4 }}>NearKart · Last updated: 19 November 2026</Text>
      </View>
      <View style={[s.card, { marginTop: 14, padding: 18 }]}>
        <Text style={{ color: INK, fontSize: 14, lineHeight: 22, marginBottom: 16 }}>
          NearKart helps customers discover nearby shops, place orders and receive updates. This policy explains what information the app handles and how it is used.
        </Text>
        {section('1. Information we collect',
          'Account information: email address and password used to create or access your account. Profile and order information: name, phone number, delivery address, orders, order items, order status, reviews and support messages you choose to send. Seller information: shop name, owner/contact details, shop location and area, products, prices, stock, business hours, delivery fees, offers, UPI ID and QR code you choose to provide.')}
        {section('2. Location and device permissions',
          'If you allow location access, NearKart can use your device location while you use the location feature to identify your area and show nearby shops or relevant local services. You can deny or turn off location permission in your device settings; some location-based features may then be unavailable. The app may register a push-notification token and basic device/platform details so order and shop notifications can be delivered.')}
        {section('3. Photos and camera',
          'If you choose to take or upload a shop, product or payment QR image, the app processes and compresses that image before saving it with the related shop or product information. Do not upload images containing information you do not want to share with the relevant shop or app users.')}
        {section('4. How we use information',
          'We use information to create and secure accounts, show shops and products, process and manage orders, support delivery or pickup, maintain seller inventory, display reviews and offers, manage optional Khata records, send order/offer notifications, respond to support requests and maintain the safety and operation of NearKart.')}
        {section('5. Service providers and sharing',
          'NearKart uses Supabase for account authentication, database and backend services, and Expo notification services to help deliver push notifications. Information is shared with the shop involved in an order when needed to fulfil that order, and with service providers that operate app features. We do not state that information is never shared: sharing is limited to these purposes, your choices and applicable legal requirements.')}
        {section('6. Payments',
          'NearKart may display a seller-provided UPI ID or QR code and payment-related order details such as a UTR/reference number where you submit one. UPI payments are handled through the payment app or provider you choose. Never share your UPI PIN, banking password or OTP in NearKart or with a seller.')}
        {section('7. Data retention and security',
          'Information is retained for as long as needed to provide the service, maintain account and order records, resolve disputes, protect users and meet legal or accounting obligations. We use service-provider security features and access controls, but no internet transmission or electronic storage method can be guaranteed to be completely secure.')}
        {section('8. Your choices and requests',
          'You can manage app permissions from your device settings and contact NearKart to request access to, correction of or deletion of personal information. Some order, payment, seller or legal records may need to be retained where required by law or for legitimate business records. To request account or data deletion, contact us using the details below and include the email address associated with your account.')}
        {section('9. Children',
          'NearKart is not designed for children under 13 to create accounts independently. If you believe a child has provided personal information, contact us so we can review the request.')}
        {section('10. Changes to this policy',
          'We may update this policy when app features or legal requirements change. The latest in-app version will show its updated date.')}
        {section('11. Contact NearKart',
          'For privacy questions, data correction or deletion requests, contact ssupportnearkert@gmail.com or call +91 8144937920.')}
        <View style={{ backgroundColor: '#fff4df', borderRadius: 12, padding: 12, marginTop: 2 }}>
          <Text style={{ color: '#80520b', fontSize: 12, lineHeight: 18 }}>
            This in-app policy is an initial notice based on the current app features. Before publishing, NearKart must also host this policy on a public webpage and verify that every statement matches the live app, backend configuration and actual data practices.
          </Text>
        </View>
      </View>
    </ScrollView>
  );
}

// ======================================================================
// SUPPORT PAGE (buyer + seller): e-mail and phone number of NearKart support
// ======================================================================
function SupportPage({ onBack, color }) {
  return (
    <ScrollView style={{ backgroundColor: BG }}>
      <View style={[s.head, { paddingBottom: 60 }]}>
        <View style={{ width: 34, height: 3, borderRadius: 2, backgroundColor: color || BLUE, marginTop: 8 }} />
        <TouchableOpacity onPress={onBack}><Text style={{ color: '#e6eeff', fontSize: 16 }}>← Back</Text></TouchableOpacity>
        <Text style={s.headT}>Customer Support</Text>
        <Text style={{ color: '#e6eeff', marginTop: 2 }}>We are happy to help you</Text>
      </View>
      <View style={[s.card, { marginTop: -40, alignItems: 'center', padding: 22 }]}>
        <View style={[s.mic, { width: 70, height: 70, borderRadius: 35, backgroundColor: 'rgba(32,197,223,0.12)' }]}>
          <RNText style={{ fontSize: 34 }}>🎧</RNText>
        </View>
        <Text style={[s.h, { marginTop: 12, marginBottom: 2 }]}>How can we help?</Text>
        <Text style={[s.sub, { textAlign: 'center' }]}>Order problem, payment question or app feedback - contact the NearKart team.</Text>
      </View>
      <TouchableOpacity style={[s.card, { flexDirection: 'row', alignItems: 'center', gap: 14, borderColor: LINE }]}
        onPress={() => openMail(SUPPORT_EMAIL)} activeOpacity={0.85}>
        <View style={[s.mic, { backgroundColor: 'rgba(32,197,223,0.12)', width: 52, height: 52, borderRadius: 16 }]}>
          <Ionicons name="mail-outline" size={25} color={BLUE} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={s.sub}>Email us</Text>
          <RNText selectable style={{ color: INK, fontWeight: '800', fontSize: 15, marginTop: 2 }}>{SUPPORT_EMAIL}</RNText>
        </View>
        <RNText style={{ color: BLUE, fontSize: 22 }}>›</RNText>
      </TouchableOpacity>
      <TouchableOpacity style={[s.card, { flexDirection: 'row', alignItems: 'center', gap: 14, borderColor: '#bfe3cf' }]}
        onPress={() => callPhone(SUPPORT_PHONE)} activeOpacity={0.85}>
        <View style={[s.mic, { backgroundColor: 'rgba(32,197,223,0.12)', width: 52, height: 52, borderRadius: 16 }]}>
          <Ionicons name="call-outline" size={25} color={BLUE} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={s.sub}>Call us</Text>
          <RNText selectable style={{ color: INK, fontWeight: '800', fontSize: 17, marginTop: 2 }}>{'+91 ' + SUPPORT_PHONE}</RNText>
        </View>
        <RNText style={{ color: GREEN, fontSize: 22 }}>›</RNText>
      </TouchableOpacity>
      <View style={{ paddingHorizontal: 14, marginTop: 14, flexDirection: 'row', gap: 10 }}>
        <Btn kind="g" t="Call now" style={{ flex: 1 }} onPress={() => callPhone(SUPPORT_PHONE)} />
        <Btn t="Send email" style={{ flex: 1 }} onPress={() => openMail(SUPPORT_EMAIL)} />
      </View>
      <View style={{ height: 30 }} />
    </ScrollView>
  );
}

// ======================================================================
// AUTH (buyer login from Profile / Orders / Place order, seller login from business card)
// ======================================================================
function AuthBox({ role, onSession, onForgot }) {
  const [mode, setMode] = useState('login');
  const [email, setEmail] = useState('');
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [good, setGood] = useState(false);
  const submit = async () => {
    if (busy) return;
    if (!email.includes('@') || pw.length < 6) { setGood(false); setMsg('Enter a valid email and a password of 6+ characters'); return; }
    setBusy(true); setMsg(''); setGood(false);
    try {
      const signup = mode !== 'login';
      const body = { email: email.trim(), password: pw };
      if (signup) body.data = { role: role === 'seller' ? 'seller' : role === 'rider' ? 'rider' : 'buyer' };
      const j = await raw(signup ? '/auth/v1/signup' : '/auth/v1/token?grant_type=password',
        { method: 'POST', body });
      if (j && j.access_token && j.user && j.user.id) {
        const meta = j.user.user_metadata || {};
        await onSession({ token: j.access_token, refresh: j.refresh_token, uid: j.user.id,
          email: j.user.email || email.trim(), expires_at: expAt(j), meta_role: meta.role, isNew: signup });
      } else if (signup && j && (j.user || j.id)) {
        const u = j.user || j;
        if (Array.isArray(u.identities) && u.identities.length === 0) {
          setGood(false); setMsg('This email is already registered. Please log in.'); setMode('login');
        } else {
          setGood(true);
          setMsg('Account created. Please confirm your email (check your inbox / spam), then log in.');
          setMode('login');
        }
      } else {
        setGood(false);
        setMsg(signup ? 'Account could not be created. Please try again.' : 'Login failed. Please try again.');
      }
    } catch (e) { setGood(false); setMsg(authErrMsg(e)); }
    setBusy(false);
  };
  return (
    <View style={s.card}>
      <Text style={s.h}>{mode === 'login' ? 'Login' : 'Create a new account'}</Text>
      <Field label="Email" value={email} onChangeText={setEmail} keyboardType="email-address" />
      <Field label="Password (6+ characters)" value={pw} onChangeText={setPw} secureTextEntry />
      <TouchableOpacity onPress={onForgot} style={{ alignSelf: 'flex-end', paddingVertical: 10 }}>
        <Text style={{ color: BLUE, fontWeight: '700' }}>Forgot Password?</Text>
      </TouchableOpacity>
      <Msg t={msg} ok={good} />
      <View style={{ height: 6 }} />
      <Btn t={busy ? 'Please wait...' : mode === 'login' ? 'Login' : 'Create account'} onPress={submit} disabled={busy}
        style={{ minHeight: 50 }} />
      <View style={{ height: 8 }} />
      <Btn kind="o" t={mode === 'login' ? 'Create a new account' : 'Already have an account? Log in'} onPress={() => { setMode(mode === 'login' ? 'signup' : 'login'); setMsg(''); setGood(false); }} />
      <Text
        style={[s.sub, { marginTop: 10 }]}>Email login is for testing. Phone OTP will come at launch.</Text>
    </View>
  );
}

function ForgotBox({ onBack }) {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [good, setGood] = useState(false);

  const submit = async () => {
    if (busy) return;
    if (!email.trim().includes('@')) {
      setGood(false);
      setMsg('Please enter a valid email address.');
      return;
    }
    setBusy(true);
    setMsg('');
    setGood(false);
    try {
      await requestPasswordReset(email);
      setGood(true);
      setMsg('If an account exists for this email, a password reset link will be sent. Please check your inbox and spam folder.');
    } catch (e) {
      setGood(false);
      setMsg(authErrMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={s.card}>
      <Text style={s.h}>Forgot Password?</Text>
      <Text style={s.sub}>
        Enter your registered email address. We will send you a password reset link.
      </Text>
      <View style={{ height: 14 }} />
      <Field label="Registered Email" value={email} onChangeText={setEmail} keyboardType="email-address" />
      <Msg t={msg} ok={good} />
      <View style={{ height: 8 }} />
      <Btn t={busy ? 'Sending...' : 'Send Reset Link'} onPress={submit} disabled={busy} style={{ minHeight: 50 }} />
      <View style={{ height: 8 }} />
      <Btn kind="o" t="Back to Login" onPress={onBack} />
    </View>
  );
}

function ResetPassword({ recovery, onDone }) {
  const [pw, setPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [good, setGood] = useState(false);

  const submit = async () => {
    if (busy) return;
    if (pw.length < 6) { setGood(false); setMsg('Password must be at least 6 characters.'); return; }
    if (pw !== confirmPw) { setGood(false); setMsg('Passwords do not match.'); return; }
    if (!recovery || !recovery.access_token) {
      setGood(false);
      setMsg('Your reset session is invalid. Please request a new reset link.');
      return;
    }
    setBusy(true);
    setMsg('');
    setGood(false);
    try {
      await raw('/auth/v1/user', { method: 'PUT', body: { password: pw } }, recovery.access_token);
      setGood(true);
      setMsg('Your password has been updated successfully.');
      setTimeout(() => { if (onDone) onDone(); }, 1200);
    } catch (e) {
      setGood(false);
      setMsg(authErrMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView keyboardShouldPersistTaps="handled" style={{ backgroundColor: BG }}
      contentContainerStyle={{ padding: 14, flexGrow: 1, justifyContent: 'center' }}>
      <View style={s.card}>
        <Text style={s.h}>Create New Password</Text>
        <Text style={s.sub}>Choose a new password for your NearKart account.</Text>
        <View style={{ height: 14 }} />
        <Field label="New Password (6+ characters)" value={pw} onChangeText={setPw} secureTextEntry />
        <Field label="Confirm New Password" value={confirmPw} onChangeText={setConfirmPw} secureTextEntry />
        <Msg t={msg} ok={good} />
        <View style={{ height: 8 }} />
        <Btn t={busy ? 'Updating...' : 'Update Password'} onPress={submit} disabled={busy} style={{ minHeight: 50 }} />
      </View>
    </ScrollView>
  );
}
function FirstLoginTrustModal({ lang, onContinue }) {
  const scale = useRef(new Animated.Value(0.88)).current;
  const opacity = useRef(new Animated.Value(0)).current;
  const rowOne = useRef(new Animated.Value(0)).current;
  const rowTwo = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.parallel([
      Animated.spring(scale, { toValue: 1, speed: 16, bounciness: 7, useNativeDriver: true }),
      Animated.timing(opacity, { toValue: 1, duration: 280, useNativeDriver: true }),
    ]).start();
    Animated.stagger(180, [
      Animated.timing(rowOne, { toValue: 1, duration: 360, useNativeDriver: true }),
      Animated.timing(rowTwo, { toValue: 1, duration: 360, useNativeDriver: true }),
    ]).start();
  }, []);
  const copy = {
    en: {
      title: 'Welcome to NearKart!',
      subtitle: 'Your Neighbourhood. Your Trusted Market.',
      intro: 'Shop from nearby stores and stay connected with your local sellers.',
      sellerTitle: 'Know Your Seller',
      sellerBody: 'Check shop details before placing an order.',
      orderTitle: 'Stay Updated',
      orderBody: 'Track your order status on NearKart.',
      footer: 'Local shops. Real people. Shopping you can trust.',
      button: "Let's Start Shopping",
    },
    hi: {
      title: 'NearKart में आपका स्वागत है!',
      subtitle: 'आपका पड़ोस, आपका भरोसेमंद बाज़ार।',
      intro: 'अपने आस-पास की दुकानों से खरीदारी करें और स्थानीय दुकानदारों से जुड़े रहें।',
      sellerTitle: 'अपने विक्रेता को जानें',
      sellerBody: 'ऑर्डर करने से पहले दुकान की जानकारी देखें।',
      orderTitle: 'हर अपडेट पाएं',
      orderBody: 'NearKart पर अपने ऑर्डर की स्थिति ट्रैक करें।',
      footer: 'स्थानीय दुकानें। अपने लोग। भरोसे के साथ खरीदारी।',
      button: 'खरीदारी शुरू करें',
    },
    or: {
      title: 'NearKart କୁ ସ୍ୱାଗତ!',
      subtitle: 'ଆପଣଙ୍କ ପଡ଼ୋଶୀ ବଜାର, ଆପଣଙ୍କ ଭରସା।',
      intro: 'ନିକଟସ୍ଥ ଦୋକାନରୁ କିଣାକିଣି କରନ୍ତୁ ଏବଂ ସ୍ଥାନୀୟ ଦୋକାନୀଙ୍କ ସହ ଯୋଡ଼ି ରୁହନ୍ତୁ।',
      sellerTitle: 'ବିକ୍ରେତାଙ୍କୁ ଜାଣନ୍ତୁ',
      sellerBody: 'ଅର୍ଡର କରିବା ପୂର୍ବରୁ ଦୋକାନର ବିବରଣୀ ଦେଖନ୍ତୁ।',
      orderTitle: 'ଅପଡେଟ୍ ପାଆନ୍ତୁ',
      orderBody: 'NearKart ରେ ଆପଣଙ୍କ ଅର୍ଡରର ସ୍ଥିତି ଟ୍ରାକ୍ କରନ୍ତୁ।',
      footer: 'ସ୍ଥାନୀୟ ଦୋକାନ। ପରିଚିତ ଲୋକ। ଭରସାର ସହ କିଣାକିଣି।',
      button: 'କିଣାକିଣି ଆରମ୍ଭ କରନ୍ତୁ',
    },
  };
  const x = copy[lang] || copy.en;
  const animatedRow = (v) => ({ opacity: v, transform: [{ translateY: v.interpolate({ inputRange: [0, 1], outputRange: [12, 0] }) }] });
  return (
    <Modal visible transparent animationType="fade" statusBarTranslucent onRequestClose={onContinue}>
      <View style={{ flex: 1, backgroundColor: 'rgba(2,10,25,0.76)', justifyContent: 'center', alignItems: 'center', padding: 22 }}>
        <Animated.View style={{ width: '100%', maxWidth: 390, backgroundColor: '#102B49', borderColor: '#2B5278', borderWidth: 1, borderRadius: 24, padding: 21, opacity, transform: [{ scale }] }}>
          <View style={{ alignItems: 'center', marginBottom: 14 }}>
            <View style={{ width: 62, height: 62, borderRadius: 19, backgroundColor: '#1D4967', alignItems: 'center', justifyContent: 'center', marginBottom: 12 }}>
              <Ionicons name="shield-checkmark" size={35} color="#55D6B1" />
            </View>
            <RNText style={{ color: '#FFFFFF', fontSize: 21, fontWeight: '900', textAlign: 'center' }}>{x.title}</RNText>
            <RNText style={{ color: '#55D6B1', fontSize: 13, fontWeight: '800', textAlign: 'center', marginTop: 7 }}>{x.subtitle}</RNText>
            <RNText style={{ color: '#DCE8F5', fontSize: 13, lineHeight: 19, textAlign: 'center', marginTop: 10 }}>{x.intro}</RNText>
          </View>
          <Animated.View style={[{ flexDirection: 'row', alignItems: 'center', backgroundColor: '#183B5D', borderRadius: 15, padding: 13, marginTop: 7 }, animatedRow(rowOne)]}>
            <Ionicons name="storefront-outline" size={25} color="#55D6B1" />
            <View style={{ flex: 1, marginLeft: 12 }}>
              <RNText style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '800' }}>{x.sellerTitle}</RNText>
              <RNText style={{ color: '#C5D5E7', fontSize: 12, lineHeight: 17, marginTop: 3 }}>{x.sellerBody}</RNText>
            </View>
          </Animated.View>
          <Animated.View style={[{ flexDirection: 'row', alignItems: 'center', backgroundColor: '#183B5D', borderRadius: 15, padding: 13, marginTop: 9 }, animatedRow(rowTwo)]}>
            <Ionicons name="receipt-outline" size={25} color="#55D6B1" />
            <View style={{ flex: 1, marginLeft: 12 }}>
              <RNText style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '800' }}>{x.orderTitle}</RNText>
              <RNText style={{ color: '#C5D5E7', fontSize: 12, lineHeight: 17, marginTop: 3 }}>{x.orderBody}</RNText>
            </View>
          </Animated.View>
          <RNText style={{ color: '#AFC4DA', fontSize: 11, textAlign: 'center', lineHeight: 16, marginTop: 15 }}>{x.footer}</RNText>
          <TouchableOpacity onPress={onContinue} activeOpacity={0.85} style={{ backgroundColor: '#20B98A', borderRadius: 14, paddingVertical: 14, paddingHorizontal: 12, alignItems: 'center', marginTop: 16 }}>
            <RNText style={{ color: '#062D25', fontSize: 14, fontWeight: '900', textAlign: 'center' }}>{x.button}</RNText>
          </TouchableOpacity>
        </Animated.View>
      </View>
    </Modal>
  );
}

function AuthScreen({ role, onSession, onClose, initialForgot }) {
  const seller = role === 'seller';
  const rider = role === 'rider';
  const [forgot, setForgot] = useState(!!initialForgot);
  return (
    <ScrollView keyboardShouldPersistTaps="handled" style={{ backgroundColor: BG }}>
      <View style={[s.head, { paddingBottom: 30, backgroundColor: BLUE }]}>
        <TouchableOpacity onPress={onClose}>
          <Text style={{ color: '#e6eeff', fontSize: 16 }}>← Back</Text>
        </TouchableOpacity>
        <View style={{ marginTop: 18 }}><Logo size={30} /></View>
        <Text style={[s.headT, { marginTop: 14 }]}>{seller ? 'Become a NearKart Partner' : rider ? 'NearKart Delivery Partner' : 'Welcome to NearKart'}</Text>
        <Text style={{ color: '#e6eeff', marginTop: 4 }}>{seller ? 'Sell your products online and reach shoppers near you' : rider ? 'Login or create your invited delivery partner account' : 'Login or sign up to continue'}</Text>
      </View>
      {forgot ? (
        <ForgotBox onBack={() => setForgot(false)} />
      ) : (
        <>
          <AuthBox role={role} onSession={onSession} onForgot={() => setForgot(true)} />
        </>
      )}
      <View style={{ padding: 14 }}><Btn kind="o" t="Continue browsing" onPress={onClose} /></View>
    </ScrollView>
  );
}

// ======================================================================
// BUYER: HOME
// ======================================================================
function ShopCard({ x, onPress, loc }) {
  const displayName = String(x && x.name || '').trim();
  const safeShopName = displayName && !/^\*+$/.test(displayName) ? displayName : 'Local Shop';
  return (
    <TouchableOpacity style={s.shopCard} onPress={() => onPress(x)} activeOpacity={0.85}>
      <Photo url={x.photo_url} name={x.name} size={78} />
      <View style={{ flex: 1 }}>
        <RNText style={s.shopN} numberOfLines={1}>{safeShopName}</RNText>
        <Text style={s.sub} numberOfLines={1}>{catLabel(x)} · {x.area || 'Nearby'}</Text>
        {x._distanceKm != null && x._distanceKm !== '' && Number.isFinite(Number(x._distanceKm)) && <Text style={[s.sub, { color: LIME, fontWeight: '800', marginTop: 3 }]}>{Number(x._distanceKm).toFixed(1)} km away</Text>}
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 6 }}>
          <Tag t={x.is_open ? '● Open' : '● Closed'} kind={x.is_open ? 'g' : 'r'} />
          <Tag t={shopDeliveryLabel(x, loc)} kind={shopDeliveryAvailable(x, loc) ? 'g' : 'y'} sm />
          <RNText style={s.sub}>{x.rating > 0 ? '★ ' + x.rating : trs('New')}</RNText>
        </View>
      {isOfferLive(x) && <RNText style={s.offer} numberOfLines={1}>🎁 {x.offer}</RNText>}
      </View>
      <RNText style={{ color: '#9aa3b2', fontSize: 22 }}>›</RNText>
    </TouchableOpacity>
  );
}
function ShopMini({ x, onPress, popular }) {
  const first = shopCats(x).find((c) => SHOP_CATS.includes(c));
  return (
    <TouchableOpacity style={s.mini} onPress={() => onPress(x)} activeOpacity={0.85}>
      <View style={{ flexDirection: 'row', gap: 10, alignItems: 'center' }}>
        <Photo url={x.photo_url} name={x.name} size={52} />
        <View style={{ flex: 1 }}>
          <RNText style={s.miniN} numberOfLines={1}>{x.name}</RNText>
          {popular && <Text style={{ color: GOLD, fontSize: 10, fontWeight: '900' }}>★ Popular Shop Near You</Text>}
          <Text style={s.sub} numberOfLines={1}>{catMeta(first).ic} {catLabel(x)}</Text>
          {x._distanceKm != null && x._distanceKm !== '' && Number.isFinite(Number(x._distanceKm)) && <Text style={[s.sub, { color: LIME, fontWeight: '800' }]}>{Number(x._distanceKm).toFixed(1)} km away</Text>}
        </View>
      </View>
      <View style={[s.rowB, { marginTop: 8 }]}>
        <Tag t={x.is_open ? '● Open' : '● Closed'} kind={x.is_open ? 'g' : 'r'} />
        <View style={s.arrow}><RNText style={{ color: BLUE, fontWeight: '800' }}>›</RNText></View>
      </View>
    </TouchableOpacity>
  );
}
function ProductTile({ p, onProduct, popular, saved, onToggleWishlist, cardWidth, onQuickAdd }) {
  const { width: screenWidth } = useWindowDimensions();
  const responsiveCardWidth = cardWidth || Math.min(230, Math.max(138, Math.floor((screenWidth - 40) / 2)));
  const out = !inStock(p), deal = isProductDealLive(p), pct = productDiscountPercent(p), original = Number(p.original_price || 0);
  const [imageBad, setImageBad] = useState(false);
  const [justAdded, setJustAdded] = useState(false);
  const cardOpacity = useRef(new Animated.Value(0)).current;
  const cardY = useRef(new Animated.Value(10)).current;
  const pressScale = useRef(new Animated.Value(1)).current;
  const heartScale = useRef(new Animated.Value(1)).current;
  const addScale = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    const entrance = Animated.parallel([
      Animated.timing(cardOpacity, { toValue: 1, duration: 260, useNativeDriver: true }),
      Animated.timing(cardY, { toValue: 0, duration: 320, useNativeDriver: true }),
    ]);
    entrance.start();
    return () => entrance.stop();
  }, [cardOpacity, cardY]);
  useEffect(() => { setImageBad(false); }, [p.image_url]);
  useEffect(() => { setJustAdded(false); }, [p.id]);
  useEffect(() => {
    if (!justAdded) return;
    const timer = setTimeout(() => setJustAdded(false), 750);
    return () => clearTimeout(timer);
  }, [justAdded]);
  useEffect(() => {
    if (!saved) return;
    Animated.sequence([
      Animated.spring(heartScale, { toValue: 1.35, speed: 28, bounciness: 8, useNativeDriver: true }),
      Animated.spring(heartScale, { toValue: 1, speed: 24, bounciness: 5, useNativeDriver: true }),
    ]).start();
  }, [saved, heartScale]);
  const rating = Number(p.rating || p.average_rating || 0);
  const tapWishlist = () => {
    Animated.sequence([
      Animated.spring(heartScale, { toValue: 1.35, speed: 28, bounciness: 8, useNativeDriver: true }),
      Animated.spring(heartScale, { toValue: 1, speed: 24, bounciness: 5, useNativeDriver: true }),
    ]).start();
    onToggleWishlist && onToggleWishlist(p);
  };
  const quickAdd = () => {
    if (justAdded) return;
    onQuickAdd && onQuickAdd(p);
    setJustAdded(true);
    Animated.sequence([
      Animated.spring(addScale, { toValue: 1.04, speed: 30, bounciness: 7, useNativeDriver: true }),
      Animated.spring(addScale, { toValue: 1, speed: 25, bounciness: 4, useNativeDriver: true }),
    ]).start();
  };
  return (
    <Animated.View style={{ width: responsiveCardWidth, opacity: cardOpacity, transform: [{ translateY: cardY }] }}>
      <Animated.View style={{ transform: [{ scale: pressScale }] }}>
        <TouchableOpacity style={[s.pcard, { width: '100%', marginHorizontal: 0, padding: screenWidth < 350 ? 9 : 12 }]} onPress={() => onProduct(p)}
          onPressIn={() => Animated.spring(pressScale, { toValue: 0.98, speed: 35, bounciness: 3, useNativeDriver: true }).start()}
          onPressOut={() => Animated.spring(pressScale, { toValue: 1, speed: 28, bounciness: 4, useNativeDriver: true }).start()}
          activeOpacity={1}>
          <View style={{ position: 'relative', width: '100%', aspectRatio: 1, borderRadius: 13, overflow: 'hidden', backgroundColor: '#f1f5fb' }}>
            {p.image_url && !imageBad ? <Image source={{ uri: p.image_url }} style={{ width: '100%', height: '100%' }} resizeMode="cover" onError={() => setImageBad(true)} /> :
              <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}><RNText style={{ color: BLUE, fontWeight: '800' }}>{(p.name || '?')[0]}</RNText></View>}
            {deal && <View style={{ position: 'absolute', top: 7, left: 7, backgroundColor: '#16a875', borderRadius: 8, paddingHorizontal: 7, paddingVertical: 4 }}>
              <RNText style={{ color: '#fff', fontSize: 10, fontWeight: '900' }}>{pct}% OFF</RNText>
            </View>}
            <TouchableOpacity onPress={(e) => { e.stopPropagation?.(); const url = 'https://sssushilkurout-star.github.io/newv1/?shop=' + encodeURIComponent(String(p.shop_id)) + '&product=' + encodeURIComponent(String(p.id)); Share.share({ message: 'Check out ' + p.name + ' on NearKart.\n' + url }); }}
              style={{ position: 'absolute', bottom: 7, left: 7, width: 30, height: 30, borderRadius: 15, backgroundColor: 'rgba(7,23,47,0.88)', alignItems: 'center', justifyContent: 'center' }}>
              <Ionicons name="share-social-outline" size={16} color="#fff" />
            </TouchableOpacity>
            {popular && <View style={{ position: 'absolute', bottom: 7, left: 43, backgroundColor: '#ffe6a8', borderRadius: 8, paddingHorizontal: 7, paddingVertical: 4 }}>
              <RNText style={{ color: '#63420b', fontSize: 9, fontWeight: '900' }}>★ POPULAR</RNText>
            </View>}
            {!!onToggleWishlist && <TouchableOpacity onPress={(e) => { e.stopPropagation?.(); tapWishlist(); }} hitSlop={8}
              style={{ position: 'absolute', top: 7, right: 7, width: 32, height: 32, borderRadius: 16, backgroundColor: '#ffffffee', alignItems: 'center', justifyContent: 'center' }}>
              <Animated.View style={{ transform: [{ scale: heartScale }] }}>
                <RNText style={{ color: saved ? '#e83e62' : '#667085', fontSize: 19, fontWeight: '900' }}>{saved ? '♥' : '♡'}</RNText>
              </Animated.View>
            </TouchableOpacity>}
          </View>
          <RNText style={[s.shopN, { marginTop: 10, fontSize: 14, minHeight: 36 }]} numberOfLines={2}>{p.name}</RNText>
          <View style={{ height: 19, justifyContent: 'center', marginTop: 3 }}>
            {!!String(p.brand_name || p.manufacturer_name || p.company_name || '').trim() &&
              <RNText style={[s.sub, { color: '#a9b8cc', fontWeight: '600' }]} numberOfLines={1}>{String(p.brand_name || p.manufacturer_name || p.company_name).trim()}</RNText>}
          </View>
          <View style={{ height: 17, justifyContent: 'center', marginTop: 1 }}>
            {!!String(p.shops && p.shops.name || '').trim() &&
              <RNText style={s.sub} numberOfLines={1}>{p.shops.name}</RNText>}
          </View>
          <View style={{ height: 22, flexDirection: 'row', alignItems: 'center', marginTop: 4 }}>
            {rating > 0 && <>
              <RNText style={{ color: '#f6c453', fontSize: 13 }}>★</RNText>
              <RNText style={[s.sub, { marginLeft: 4 }]}>{rating.toFixed(1)}</RNText>
            </>}
          </View>
          <View style={{ marginTop: 9 }}>
            <View style={{ flexDirection: 'row', alignItems: 'baseline', flexWrap: 'nowrap' }}>
              <RNText numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.82}
                style={{ color: '#f4f7ff', fontSize: 17, fontWeight: '900', flexShrink: 1 }}>
                {p.variant_min_price != null ? 'From ' : ''}{money(p.variant_min_price != null ? p.variant_min_price : p.price)}
                <RNText style={{ color: '#a9b8cc', fontSize: 11, fontWeight: '600' }}>/{unitLabel(p.unit)}</RNText>
              </RNText>
              {deal && original > Number(p.price) && <RNText style={{ color: MUTE, fontSize: 11, textDecorationLine: 'line-through', marginLeft: 7 }}>{money(original)}</RNText>}
            </View>
            {out ? <View style={{ marginTop: 9 }}><Tag t="Out of stock" kind="r" sm /></View> : !!onQuickAdd && <Animated.View style={{ transform: [{ scale: addScale }], marginTop: 10 }}>
              <TouchableOpacity onPress={(e) => { e.stopPropagation?.(); quickAdd(); }}
                style={{ backgroundColor: justAdded ? GREEN : '#20b982', borderRadius: 10, height: 40, width: '100%', alignItems: 'center', justifyContent: 'center' }}>
                <RNText style={{ color: '#fff', fontWeight: '900', fontSize: 13 }}>{justAdded ? '✓ Added' : '+ Add'}</RNText>
              </TouchableOpacity>
            </Animated.View>}
          </View>
        </TouchableOpacity>
      </Animated.View>
    </Animated.View>
  );
}
function BuyerSavedProducts({ title, items, onBack, onProduct, wishlistIds, onToggleWishlist }) {
  return (
    <ScrollView style={{ flex: 1, backgroundColor: BG }}>
      <View style={[s.head, { paddingBottom: 18 }]}>
        <TouchableOpacity onPress={onBack}><RNText style={{ color: '#dce7fa', fontSize: 15 }}>← Back</RNText></TouchableOpacity>
        <Text style={s.headT}>{title}</Text>
        <RNText style={{ color: '#dce7fa', marginTop: 3 }}>{items.length} products</RNText>
      </View>
      <View style={{ padding: 14 }}>
        {items.length === 0 ? <Text style={s.empty}>No products here yet. Explore NearKart and save products you like.</Text> :
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between' }}>
            {items.map((p) => <ProductTile key={String(p.id)} p={p} onProduct={onProduct}
              saved={wishlistIds.includes(String(p.id))} onToggleWishlist={onToggleWishlist} />)}
          </View>}
      </View>
    </ScrollView>
  );
}

function HomeDesignSections({ design, categories, products, shops, onShop, onProduct, onCategory, wishlistIds, onToggleWishlist }) {
  const sections = Array.isArray(design?.config?.sections) ? design.config.sections.filter((item) => item && item.enabled !== false) : [];
  const page = design?.config?.page || {};
  const dark = page.theme === 'dark_marketplace';
  const pageBg = page.background || (dark ? '#07142B' : BG);
  const surface = page.surface_color || (dark ? '#0F2547' : SURFACE);
  const textColor = page.text_color || (dark ? '#FFFFFF' : INK);
  const mutedColor = page.muted_text_color || (dark ? '#9FB3D1' : MUTE);
  const accent = page.accent_color || (dark ? '#2DD4BF' : BLUE);
  const radius = Math.max(8, Math.min(28, Number(page.border_radius) || 16));
  const spacing = Math.max(8, Math.min(28, Number(page.content_spacing) || 16));
  const { width } = useWindowDimensions();
  const [expanded, setExpanded] = useState({});
  if (!sections.length) return null;
  const toggleExpanded = (id) => setExpanded((prev) => ({ ...prev, [id]: !prev[id] }));
  const heading = (section, id) => (
    <View style={{ marginHorizontal: 14, marginBottom: 8, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
      <View style={{ flex: 1 }}>
        {!!section.title && <Text style={{ color: textColor, fontSize: 18, fontWeight: '900' }}>{String(section.title).trim()}</Text>}
        {!!section.subtitle && <Text style={{ color: mutedColor, fontSize: 12, marginTop: 3 }}>{String(section.subtitle).trim()}</Text>}
      </View>
      {!!section.see_all && <TouchableOpacity onPress={() => toggleExpanded(id)} hitSlop={8}>
        <Text style={{ color: accent, fontSize: 12, fontWeight: '800' }}>{expanded[id] ? 'Show less' : (section.see_all.label || 'See all')}</Text>
      </TouchableOpacity>}
    </View>
  );
  return (
    <View style={{ backgroundColor: pageBg, paddingBottom: 6 }}>
      {sections.map((section, index) => {
        const key = String(section.id || section.type + '-' + index);
        const title = String(section.title || '').trim();
        const subtitle = String(section.subtitle || '').trim();
        const limit = Math.max(1, Math.min(12, Number(section.limit) || 8));
        const isExpanded = !!expanded[key];
        const columns = Math.max(1, Math.min(4, Number(section.columns) || 2));
        const cardGap = 10;
        const cardWidth = Math.max(110, Math.floor((width - 28 - cardGap * (columns - 1)) / columns));
        if (section.type === 'banner') return (
          <View key={key} style={{ marginHorizontal: 14, marginTop: spacing - 3, borderRadius: Math.max(8, Number(section.border_radius) || radius), minHeight: Math.max(110, Math.min(280, Number(section.height) || 142)), padding: spacing, backgroundColor: section.background || page.primary_color || '#123b70', overflow: 'hidden', justifyContent: 'center' }}>
            {!!section.image_url && <Image source={{ uri: section.image_url }} style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, width: '100%', height: '100%', opacity: 0.34 }} resizeMode="cover" />}
            {!!title && <Text style={{ color: section.text_color || textColor, fontSize: Math.min(26, Math.max(18, Math.round(width * 0.055))), fontWeight: '900', textAlign: section.alignment === 'center' ? 'center' : 'left' }}>{title}</Text>}
            {!!subtitle && <Text style={{ color: section.text_color || textColor, fontSize: 13, marginTop: 7, lineHeight: 19, textAlign: section.alignment === 'center' ? 'center' : 'left' }}>{subtitle}</Text>}
          </View>
        );
        if (section.type === 'text') return (
          <View key={key} style={{ marginHorizontal: 14, marginTop: spacing - 1, padding: spacing, borderRadius: radius, backgroundColor: section.background || surface, borderWidth: 1, borderColor: page.border_color || (dark ? '#203B60' : LINE) }}>
            {!!title && <Text style={{ color: textColor, fontSize: 17, fontWeight: '900', marginBottom: 3 }}>{title}</Text>}
            {!!subtitle && <Text style={{ color: mutedColor, fontSize: 13 }}>{subtitle}</Text>}
          </View>
        );
        if (section.type === 'categories') {
          const items = isExpanded ? categories : categories.slice(0, limit);
          return (
            <View key={key} style={{ marginTop: spacing }}>
              {heading(section, key)}
              {section.layout === 'grid' ? (
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 14, gap: 8 }}>
                  {items.map((item) => <TouchableOpacity key={item.k} onPress={() => onCategory(item.k)} style={{ width: Math.floor((width - 28 - 8 * (columns - 1)) / columns), minHeight: 44, padding: 9, borderRadius: 12, backgroundColor: surface, borderWidth: 1, borderColor: dark ? '#203B60' : LINE, justifyContent: 'center', alignItems: 'center' }}>
                    <Text style={{ color: textColor, fontSize: 12, fontWeight: '700', textAlign: 'center' }} numberOfLines={2}>{item.k}</Text>
                  </TouchableOpacity>)}
                </View>
              ) : <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 14, paddingTop: 5 }}>
                {items.map((item) => <Chip key={item.k} t={item.k} onPress={() => onCategory(item.k)} color={accent} />)}
              </ScrollView>}
            </View>
          );
        }
        if (section.type === 'products') {
          const filtered = products.filter((item) => !section.category || String(normalizeCategoryName(item.category)).toLowerCase() === String(normalizeCategoryName(section.category)).toLowerCase());
          const sorted = section.sort === 'newest' ? [...filtered].sort((a,b) => new Date(b.created_at || 0) - new Date(a.created_at || 0)) : filtered;
          const list = sorted.slice(0, isExpanded ? 12 : limit);
          return (
            <View key={key} style={{ marginTop: spacing }}>
              {heading(section, key)}
              {section.layout === 'horizontal' ? <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 14, gap: 10 }}>
                {list.map((item) => <ProductTile key={String(item.id)} p={item} cardWidth={Math.min(210, Math.max(138, Math.round(width * 0.46)))} onProduct={onProduct} saved={wishlistIds.includes(String(item.id))} onToggleWishlist={onToggleWishlist} />)}
              </ScrollView> : <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-start', columnGap: cardGap, rowGap: 10, paddingHorizontal: 14 }}>
                {list.map((item) => <ProductTile key={String(item.id)} p={item} cardWidth={cardWidth} onProduct={onProduct} saved={wishlistIds.includes(String(item.id))} onToggleWishlist={onToggleWishlist} />)}
              </View>}
              {!list.length && <Text style={{ color: mutedColor, marginHorizontal: 14 }}>Products will appear here when available.</Text>}
            </View>
          );
        }
        if (section.type === 'shops') {
          const filtered = shops.filter((item) => !section.category || shopCats(item).some((name) => String(name).toLowerCase() === String(section.category).toLowerCase()));
          const list = filtered.slice(0, isExpanded ? 12 : limit);
          return (
            <View key={key} style={{ marginTop: spacing }}>
              {heading(section, key)}
              <View style={{ paddingHorizontal: 14 }}>
                {list.map((item) => <ShopMini key={String(item.id)} x={section.show_distance === false ? { ...item, _distanceKm: null } : item} onPress={onShop} />)}
                {!list.length && <Text style={{ color: mutedColor, paddingVertical: 10 }}>{section.empty_state || 'No shops available right now.'}</Text>}
              </View>
            </View>
          );
        }
        return null;
      })}
    </View>
  );
}

function Home({ categories = [], homeCategories = [], homeDesign = null, activeCategoryTab, setActiveCategoryTab, shops, products, loading, err, loc, onLoc, onShop, onProduct, onReload, onMenu, onBell,
  onProfile, onCats, onCat, bellCount, recentProducts = [], wishlistProducts = [], wishlistIds = [], onToggleWishlist, onWishlist, onAdd }) {
  const { width: windowWidth } = useWindowDimensions();
  const dealCardWidth = Math.min(230, Math.max(145, Math.floor((windowWidth - 40) / 2.15)));
  const compactCardWidth = Math.min(210, Math.max(138, Math.round(windowWidth * 0.46)));
  // Keep the proven native Buyer homepage as the default. Admin-published custom layouts opt in explicitly.
  const useCustomHome = homeDesign?.config?.page?.layout_mode === 'custom';
  const bannerImageHeight = Math.min(190, Math.max(128, Math.round(windowWidth * 0.43)));
  const bannerTitleSize = Math.min(24, Math.max(17, Math.round(windowWidth * 0.055)));
  const bannerIconSize = Math.min(64, Math.max(42, Math.round(windowWidth * 0.15)));
  const [q, setQ] = useState('');
  const [bi, setBi] = useState(0);
  const [fOpen, setFOpen] = useState(false);
  const [onlyOpen, setOnlyOpen] = useState(false);
  const [fcat, setFcat] = useState(null);
  // Subtle animated blue glow behind the home header; category scrollers remain unchanged.
  const headerWave = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const wave = Animated.loop(Animated.sequence([
      Animated.timing(headerWave, { toValue: 1, duration: 6500, useNativeDriver: true }),
      Animated.timing(headerWave, { toValue: 0, duration: 6500, useNativeDriver: true }),
    ]));
    wave.start();
    return () => wave.stop();
  }, [headerWave]);
  useEffect(() => { if (fcat && !SHOP_CATS.includes(fcat)) setFcat(null); }, [fcat, SHOP_CATS.join('|')]);
  const [allShops, setAllShops] = useState(false);
  const [sp, setSp] = useState([]); // extra products found on the server for the search text
  const [popularProductIds, setPopularProductIds] = useState([]);
  const [adminPromotions, setAdminPromotions] = useState([]);
  const shopsRef = useRef(shops);
  shopsRef.current = shops;
  const hasBuyerGps = hasValidGps(loc);
  const locationShops = shopsForBuyerLocation(shops, loc);
  // Keep the existing distance order/calculation intact; only group delivery-area shops first.
  const deliveryAreaShops = locationShops.filter((x) => shopInsideDeliveryRadius(x, loc));
  const outsideDeliveryAreaShops = locationShops.filter((x) => !shopInsideDeliveryRadius(x, loc));
  const allLocationShops = [...deliveryAreaShops, ...outsideDeliveryAreaShops];
  const popularShopIds = new Set(deliveryAreaShops
    .filter((x) => Number(x.rating || 0) >= 4 && Number(x.rating_count || x.reviews_count || 0) >= 1)
    .sort((a, b) => Number(b.rating || 0) - Number(a.rating || 0) || Number(b.rating_count || b.reviews_count || 0) - Number(a.rating_count || a.reviews_count || 0) || Number(a._distanceKm || 0) - Number(b._distanceKm || 0))
    .slice(0, 4).map((x) => String(x.id)));
  const nearbyShopIds = new Set(deliveryAreaShops.map((x) => String(x.id)));
  const shopOfferById = new Map(allLocationShops.map((x) => [String(x.id), isOfferLive(x) ? shopOfferPercent(x) : 0]));
  const eligibleShopIds = new Set(allLocationShops.map((x) => String(x.id)));
  const offers = allLocationShops.filter((x) => x.offer);
  const slides = [{ t1: 'Great deals', t2: 'near you', d: 'Discover offers from local shops' },
    ...adminPromotions.slice(0, 4).map((x) => {
      const shop = allLocationShops.find((item) => String(item.id) === String(x.shop_id));
      return { t1: x.title || shop?.name || 'Featured shop', t2: shop?.name || x.placement.replace(/_/g, ' '), d: x.description || 'Promoted on NearKart', shop, image: x.banner_url || shop?.photo_url || null };
    }),
    ...offers.slice(0, 4).map((x) => ({ t1: x.name, t2: x.offer, d: x.area, shop: x, image: x.offer_image_url || null }))];
  useEffect(() => {
    const t = setInterval(() => setBi((i) => (i + 1) % slides.length), 4500);
    return () => clearInterval(t);
  }, [slides.length]);
  const cur = bi % slides.length;
  const sl = slides[cur];
  const bannerOpacity = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    Animated.sequence([
      Animated.timing(bannerOpacity, { toValue: 0.72, duration: 180, useNativeDriver: true }),
      Animated.timing(bannerOpacity, { toValue: 1, duration: 260, useNativeDriver: true }),
    ]).start();
  }, [cur]);

  // Lightweight native-driver entrance for the buyer home screen.
  const screenOpacity = useRef(new Animated.Value(0)).current;
  const screenTranslateY = useRef(new Animated.Value(12)).current;
  useEffect(() => {
    const entrance = Animated.parallel([
      Animated.timing(screenOpacity, { toValue: 1, duration: 260, useNativeDriver: true }),
      Animated.timing(screenTranslateY, { toValue: 0, duration: 320, useNativeDriver: true }),
    ]);
    entrance.start();
    return () => entrance.stop();
  }, [screenOpacity, screenTranslateY]);

  const ql = q.trim().toLowerCase();
  const selectedCategory = activeCategoryTab === 'For You' ? null : activeCategoryTab;
  const visibleRecentProducts = selectedCategory
    ? recentProducts.filter((p) => normalizeCategoryName(p.category) === selectedCategory)
    : recentProducts;
  // Buyer interest is inferred only from products they intentionally saved or recently opened.
  // No extra profile data or new backend table is required.
  const interestCategoryScores = {};
  wishlistProducts.forEach((p) => {
    const key = String(normalizeCategoryName(p && p.category) || '').trim().toLowerCase();
    if (key) interestCategoryScores[key] = (interestCategoryScores[key] || 0) + 3;
  });
  recentProducts.forEach((p) => {
    const key = String(normalizeCategoryName(p && p.category) || '').trim().toLowerCase();
    if (key) interestCategoryScores[key] = (interestCategoryScores[key] || 0) + 2;
  });
  const hasShoppingInterests = Object.keys(interestCategoryScores).length > 0;
  const quickAddProduct = (p) => {
    const shop = shops.find((x) => String(x.id) === String(p.shop_id));
    if (!shop || p.variant_min_price != null || p.has_variants) { onProduct(p); return; }
    onAdd && onAdd(shop, p, 1);
    Alert.alert('Added to cart', p.name + ' added to your cart.');
  };

  useEffect(() => {
    let dead = false;
    const now = encodeURIComponent(new Date().toISOString());
    api('/rest/v1/shop_promotions?select=id,shop_id,title,description,banner_url,placement,priority&is_active=eq.true&starts_at=lte.' + now + '&ends_at=gt.' + now + '&placement=in.(home_banner,featured_shop,special_offers)&order=priority.desc&limit=8')
      .then((rows) => { if (!dead) setAdminPromotions(Array.isArray(rows) ? rows : []); })
      .catch(() => { if (!dead) setAdminPromotions([]); });
    return () => { dead = true; };
  }, []);

  // Sales ranking comes from a privacy-safe Supabase RPC; until installed, the UI safely shows no sales badge.
  useEffect(() => {
    let dead = false;
    rpc('buyer_popular_products', { p_limit: 8 }).then((rows) => {
      const list = Array.isArray(rows) ? rows : (rows && Array.isArray(rows.products) ? rows.products : []);
      if (!dead) setPopularProductIds(list.map((x) => String(x.product_id || x.id || '')).filter(Boolean));
    }).catch(() => { if (!dead) setPopularProductIds([]); });
    return () => { dead = true; };
  }, []);

  // server side search (so products beyond the first 60 are found too), with aliases
  useEffect(() => {
    if (ql.length < 2) { setSp([]); return undefined; }
    let dead = false;
    const t = setTimeout(async () => {
      try {
        const first = ql.split(/\s+/)[0];
        const terms = termsFor(first).map((x) => x.replace(/[,()*%]/g, '')).filter((x) => x.length >= 2).slice(0, 10);
        if (!terms.length) return;
        const or = terms.map((x) => 'name.ilike.*' + encodeURIComponent(x) + '*').join(',');
        const r = await api('/rest/v1/products?active=eq.true&select=*&limit=40&or=(' + or + ')');
        if (!dead && Array.isArray(r)) setSp(await withVariantInventory(withShopNames(r, shopsRef.current)));
      } catch (e) { /* local results are still shown */ }
    }, 350);
    return () => { dead = true; clearTimeout(t); };
  }, [ql]);

  const filtering = !!ql || onlyOpen || !!fcat;
  const shopPool = allLocationShops;
  const fShops = shopPool.filter((x) =>
    (!selectedCategory || shopCats(x).some((v) => String(v).toLowerCase() === String(selectedCategory).toLowerCase())) &&
    (!ql || matchText(x.name + ' ' + catLabel(x) + ' ' + x.area, ql)) &&
    (!onlyOpen || x.is_open) && (!fcat || shopCats(x).includes(fcat)));
  const pText = (p) => (p.name || '') + ' ' + (p.category || '') + ' ' + (p.brand_name || '');
  const eligibleProducts = products.filter((p) =>
    (ql || eligibleShopIds.has(String(p.shop_id))) &&
    (!selectedCategory || String(normalizeCategoryName(p.category)).toLowerCase() === String(selectedCategory).toLowerCase()));
  const eligibleSearchProducts = sp;
  const fProds = ql
    ? dedupeById([...eligibleProducts.filter((p) => matchText(pText(p), ql)), ...eligibleSearchProducts.filter((p) => matchText(pText(p), ql))])
    : eligibleProducts;
  const shownProds = ql ? fProds : fProds.slice(0, 12);
  const highDiscountProducts = !filtering ? eligibleProducts.filter((p) => {
    if (!nearbyShopIds.has(String(p.shop_id)) || !inStock(p)) return false;
    const shopOffer = shopOfferById.get(String(p.shop_id)) || 0;
    const productDiscount = productDiscountPercent(p);
    if (shopOffer >= 50) return isProductDealLive(p) && productDiscount > 0 && productDiscount <= 25;
    if (shopOffer >= 40) return isProductDealLive(p) && productDiscount > 0 && productDiscount <= 15;
    if (shopOffer >= 30) return true;
    return false;
  }).sort((a, b) => productDiscountPercent(b) - productDiscountPercent(a)) : [];
  // Smart Local Deals: only in-stock offers from shops whose delivery radius covers this buyer.
  // Saved categories receive a stronger relevance boost than recently viewed categories.
  const smartLocalDeals = (!filtering && hasBuyerGps ? highDiscountProducts.map((p) => {
    const categoryKey = String(normalizeCategoryName(p.category) || '').trim().toLowerCase();
    const interestScore = interestCategoryScores[categoryKey] || 0;
    const shop = shops.find((x) => String(x.id) === String(p.shop_id));
    const distance = shop && Number.isFinite(Number(shop._distanceKm)) ? Number(shop._distanceKm) : 999;
    const shopOffer = shopOfferById.get(String(p.shop_id)) || 0;
    const productOffer = productDiscountPercent(p);
    return { product: p, score: interestScore * 100 + productOffer * 2 + shopOffer + Math.max(0, 10 - distance), distance };
  }).sort((a, b) => b.score - a.score || a.distance - b.distance).slice(0, 8).map((x) => x.product) : []);
  // Category-wise deals use the existing live product prices, stock and shop records.
  // No buyer/seller distance calculation is changed here.
  const categoryDeals = !filtering ? CATS.filter((cat) => !selectedCategory || String(cat.k).toLowerCase() === String(selectedCategory).toLowerCase()).map((cat) => ({
    category: cat.k,
    products: eligibleProducts
      .filter((p) => String(normalizeCategoryName(p.category)).toLowerCase() === String(cat.k).toLowerCase() && nearbyShopIds.has(String(p.shop_id)) && inStock(p) && isProductDealLive(p) && !visibleRecentProducts.some((recent) => String(recent.id) === String(p.id)))
      .sort((a, b) => productDiscountPercent(b) - productDiscountPercent(a))
      .slice(0, 4),
  })).filter((x) => x.products.length > 0) : [];
  // if every match is out of stock, suggest related products that ARE available
  let alts = [];
  if (ql && fProds.length > 0 && !fProds.some(inStock)) {
    const cs = {};
    fProds.forEach((p) => { if (p.category && SHOP_CATS.includes(p.category)) cs[p.category] = 1; });
    alts = dedupeById([...eligibleProducts, ...eligibleSearchProducts])
      .filter((p) => inStock(p) && cs[p.category] && !fProds.some((m) => m.id === p.id)).slice(0, 6);
  }
  const mCats = ql ? CATS.filter((c) => matchText(c.k, ql)) : [];
  // View All Shops uses one global nearest-first distance order, regardless of delivery radius.
  const allShopsSortedByDistance = [...fShops].sort((a, b) => {
    if (a._distanceKm == null) return 1;
    if (b._distanceKm == null) return -1;
    return a._distanceKm - b._distanceKm;
  });
  const shownShops = filtering ? fShops : allShops ? allShopsSortedByDistance : fShops.slice(0, 4);
  const noShops = !loading && !err && fShops.length === 0;
  const noAny = ql ? noShops && fProds.length === 0 && mCats.length === 0 : noShops;
  return (
    <Animated.View style={{ flex: 1, opacity: screenOpacity, transform: [{ translateY: screenTranslateY }] }}>
    <ScrollView refreshControl={<RefreshControl refreshing={loading} onRefresh={onReload} />} keyboardShouldPersistTaps="handled">
      <View style={[s.head, { paddingBottom: 22, overflow: 'hidden' }]}>
        <Animated.View pointerEvents="none" style={{
          position: 'absolute', top: -88, left: -90, width: 340, height: 205, borderRadius: 150,
          backgroundColor: '#0759bd',
          opacity: headerWave.interpolate({ inputRange: [0, 1], outputRange: [0.13, 0.38] }),
          transform: [
            { translateX: headerWave.interpolate({ inputRange: [0, 1], outputRange: [-24, 95] }) },
            { rotate: '-18deg' },
          ],
        }} />
        <Animated.View pointerEvents="none" style={{
          position: 'absolute', top: 86, right: -150, width: 330, height: 150, borderRadius: 120,
          backgroundColor: '#087fd0',
          opacity: headerWave.interpolate({ inputRange: [0, 1], outputRange: [0.08, 0.27] }),
          transform: [
            { translateX: headerWave.interpolate({ inputRange: [0, 1], outputRange: [55, -65] }) },
            { rotate: '-12deg' },
          ],
        }} />
        <View style={s.rowB}>
          <View style={{ flexDirection: 'row', alignItems: 'center', flex: 1, minWidth: 0 }}>
            <Logo />
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14, flexShrink: 0 }}>
            <TouchableOpacity onPress={onWishlist} style={{ padding: 2 }}>
              <RNText style={{ fontSize: 23, color: '#fff' }}>♡</RNText>
            </TouchableOpacity>
            <TouchableOpacity onPress={onBell}>
              <RNText style={{ fontSize: 24 }}>🔔</RNText>
              {!!bellCount && <View style={s.badge}><RNText style={s.badgeT}>{bellCount > 9 ? '9+' : bellCount}</RNText></View>}
            </TouchableOpacity>
            <TouchableOpacity onPress={onProfile} style={[s.avatarS, { width: 40, height: 40, borderRadius: 20 }]}>
              <RNText style={{ fontSize: 20 }}>👤</RNText>
            </TouchableOpacity>
          </View>
        </View>
        <Text style={s.hello}>Hello, <Text style={{ color: LIME }}>Shopper!</Text> 👋</Text>
        <TouchableOpacity onPress={onLoc}
          style={{ flexDirection: 'row', alignItems: 'center', marginTop: 8, gap: 8 }}>
          <Ionicons name="location-outline" size={16} color="#cfdcf7" />
          <Text style={{ color: '#cfdcf7' }}>Delivering to</Text>
          <RNText
            style={{ color: '#fff', fontWeight: '800', flexShrink: 1 }} numberOfLines={1}>• {loc && loc.area ? loc.area : trs('Select your location')} ⌄</RNText>
        </TouchableOpacity>
        <View style={s.searchRow}>
          <Ionicons name="search-outline" size={18} color="#cfdcf7" />
          <TextInput
            style={s.searchIn} placeholder="Search products, shops, and categories" placeholderTextColor="#8a93a6" value={q} onChangeText={setQ} />
          <View style={{ width: 1, height: 22, backgroundColor: LINE }} />
          <TouchableOpacity onPress={() => setFOpen(!fOpen)} style={{ paddingLeft: 4 }}>
            <Ionicons name="options-outline" size={20} color={fOpen || onlyOpen || fcat ? BLUE : MUTE} />
          </TouchableOpacity>
        </View>
      </View>

      {useCustomHome && <HomeDesignSections design={homeDesign} categories={categories} products={products} shops={allLocationShops}
        onShop={onShop} onProduct={onProduct} onCategory={onCat} wishlistIds={wishlistIds} onToggleWishlist={onToggleWishlist} />}
      {!useCustomHome && (<React.Fragment>
      {fOpen && (
        <View style={s.card}>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
            <Chip t="Open now" on={onlyOpen} onPress={() => setOnlyOpen(!onlyOpen)} />
            <Chip t="All" on={!fcat} onPress={() => setFcat(null)} />
            {CATS.map((c) => <Chip key={c.k} t={c.k} on={fcat === c.k} onPress={() => setFcat(fcat === c.k ? null : c.k)} />)}
          </View>
        </View>
      )}

      {mCats.length > 0 && (
        <View style={s.card}>
          <Text style={s.h}>Categories</Text>
          <View
            style={{ flexDirection: 'row', flexWrap: 'wrap' }}>{mCats.map((c) => <Chip key={c.k} t={c.k} onPress={() => onCat(c.k)} />)}</View>
        </View>
      )}

      {!filtering && (
        <View style={{ backgroundColor: '#102b58', paddingVertical: 8, paddingLeft: 12 }}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ alignItems: 'flex-end', paddingRight: 10, gap: 14 }}>
            <TouchableOpacity activeOpacity={0.8} onPress={() => { setActiveCategoryTab('For You'); setQ(''); setFcat(null); setOnlyOpen(false); setAllShops(false); }}
              style={{ alignItems: 'center', minWidth: 64, paddingBottom: 2 }}>
              <View style={{ width: 50, height: 50, borderRadius: 25, backgroundColor: '#173b65', borderWidth: 1, borderColor: activeCategoryTab === 'For You' ? LIME : '#315b7c', alignItems: 'center', justifyContent: 'center' }}>
                <Ionicons name="bag-handle-outline" size={29} color="#fff" />
              </View>
              <Text style={{ color: '#fff', fontSize: 11, fontWeight: activeCategoryTab === 'For You' ? '900' : '600', marginTop: 4 }}>For You</Text>
              <View style={{ height: 3, width: 38, borderRadius: 2, backgroundColor: activeCategoryTab === 'For You' ? LIME : 'transparent', marginTop: 5 }} />
            </TouchableOpacity>
            {homeCategories.map((c) => (
              <TouchableOpacity key={c.id || c.k} activeOpacity={0.85} onPress={() => { setActiveCategoryTab(c.k); setQ(''); setFcat(null); setOnlyOpen(false); setAllShops(false); }}
                style={{ alignItems: 'center', minWidth: 58, maxWidth: 82, paddingBottom: 2 }}>
                <View style={{ width: 50, height: 50, borderRadius: 25, backgroundColor: '#173b65', borderWidth: 1, borderColor: activeCategoryTab === c.k ? LIME : '#315b7c', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
                  {c.image_url ? <Image source={{ uri: c.image_url }} style={{ width: 50, height: 50, borderRadius: 25 }} resizeMode="cover" /> : <Ionicons name={c.icon_name || categoryIconName(c.k)} size={29} color="#fff" />}
                </View>
                <Text style={{ color: '#f3f7ff', fontSize: 11, fontWeight: activeCategoryTab === c.k ? '900' : '600', marginTop: 4, textAlign: 'center' }} numberOfLines={1}>{c.k}</Text>
                <View style={{ height: 3, width: 38, borderRadius: 2, backgroundColor: activeCategoryTab === c.k ? LIME : 'transparent', marginTop: 2 }} />
              </TouchableOpacity>
            ))}
          </ScrollView>
        </View>
      )}

      {!filtering && (
        <TouchableOpacity activeOpacity={sl.shop ? 0.8 : 1} onPress={() => sl.shop && onShop(sl.shop)}
          style={[s.banner, { opacity: bannerOpacity, padding: windowWidth < 350 ? 12 : 18 }]}>
          {sl.image ? (
            <View style={{ width: '100%', height: bannerImageHeight, borderRadius: 16, overflow: 'hidden', backgroundColor: '#102b4d' }}>
              <Image source={{ uri: sl.image }} style={{ width: '100%', height: '100%' }} resizeMode="cover" />
              <View style={{ position: 'absolute', left: 0, right: 0, bottom: 0, paddingHorizontal: 12, paddingVertical: 8, backgroundColor: 'rgba(5,18,38,0.68)' }}>
                <RNText style={{ color: '#fff', fontWeight: '900', fontSize: Math.min(16, Math.max(12, windowWidth * 0.038)) }} numberOfLines={1} adjustsFontSizeToFit>{sl.t1} · {sl.t2}</RNText>
                <RNText style={{ color: '#e5efff', fontSize: Math.min(11, Math.max(9, windowWidth * 0.027)) }} numberOfLines={1} adjustsFontSizeToFit>{sl.d}</RNText>
              </View>
              <View style={{ position: 'absolute', bottom: 7, right: 10, flexDirection: 'row', gap: 5 }}>
                {slides.map((_, i) => <View key={i} style={{ height: 5, width: i === cur ? 18 : 5, borderRadius: 3, backgroundColor: i === cur ? '#fff' : '#aab7ca' }} />)}
              </View>
            </View>
          ) : (
            <>
              <View style={{ flex: 1 }}>
                <RNText style={{ fontSize: bannerTitleSize, fontWeight: '800', color: '#f3f7ff', flexShrink: 1 }} numberOfLines={1} adjustsFontSizeToFit>{sl.shop ? sl.t1 : trs(sl.t1)}</RNText>
                <RNText style={{ fontSize: bannerTitleSize, fontWeight: '800', color: GREEN, flexShrink: 1 }} numberOfLines={1} adjustsFontSizeToFit>{sl.shop ? sl.t2 : trs(sl.t2)}</RNText>
                <RNText style={{ color: '#c3d8e9', marginTop: 4, flexShrink: 1, fontSize: Math.min(14, Math.max(10, windowWidth * 0.034)) }} numberOfLines={2} adjustsFontSizeToFit>{sl.shop ? sl.d : trs(sl.d)}</RNText>
                <View style={{ flexDirection: 'row', gap: 6, marginTop: 12 }}>
                  {slides.map((_, i) => <View key={i} style={{ height: 6, width: i === cur ? 26 : 6, borderRadius: 3, backgroundColor: i === cur ? BLUE : '#c3cde2' }} />)}
                </View>
              </View>
              <Ionicons name="cart-outline" size={bannerIconSize} color="#72e4f3" />
            </>
          )}
        </TouchableOpacity>
      )}

      <View style={{ padding: 14 }}>
        <Msg t={err} />
        {loading && <SkeletonRows count={3} compact />}

        <View style={s.rowB}>
          <Text style={s.h}>Shops Near You</Text>
          {!filtering && fShops.length > 0 && (
            <TouchableOpacity onPress={() => setAllShops(!allShops)}>
              <Text style={s.link}>{allShops ? 'Show Nearby' : 'View All Shops →'}</Text>
            </TouchableOpacity>
          )}
        </View>
        {noAny && <Text
          style={s.empty}>{!hasBuyerGps ? 'Set your current GPS location to see only shops that deliver to you.' : filtering ? 'No results found.' : 'No delivery shops found within your location range.'}</Text>}
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between' }}>
          {shownShops.map((x) => <ShopMini key={x.id} x={x} onPress={onShop} popular={popularShopIds.has(String(x.id))} />)}
        </View>

        {!filtering && visibleRecentProducts.length > 0 && <>
          <View style={[s.rowB, { marginTop: 18, marginBottom: 8 }]}>
            <Text style={s.h}>Recently Viewed</Text>
            <TouchableOpacity onPress={() => onWishlist('recent')}><Text style={s.link}>View All →</Text></TouchableOpacity>
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 10, paddingBottom: 2 }}>
            {visibleRecentProducts.slice(0, 8).map((p) => <ProductTile key={'recent'+p.id} p={p} cardWidth={compactCardWidth}
              onProduct={onProduct} saved={wishlistIds.includes(String(p.id))} onToggleWishlist={onToggleWishlist} onQuickAdd={quickAddProduct} />)}
          </ScrollView>
        </>}
        {smartLocalDeals.length > 0 && <View style={{ marginTop: 18 }}>
          <View style={s.rowB}>
            <Text style={[s.h, { color: '#ff7790' }]}>🎯 Smart Local Deals</Text>
            <Text style={{ color: MUTE, fontSize: 10, fontWeight: '800' }}>NEAR YOU</Text>
          </View>
          <Text style={[s.sub, { marginTop: 3, marginBottom: 9 }]}>
            {hasShoppingInterests ? 'Picked from categories you save and explore, at shops delivering to your location.' : 'Popular discounted products from shops delivering to your location.'}
          </Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 10, paddingRight: 14, paddingBottom: 4 }}>
            {smartLocalDeals.map((p) => <ProductTile key={'smart-local-' + p.id} p={p} cardWidth={compactCardWidth} onProduct={onProduct}
              popular={popularProductIds.includes(String(p.id))} saved={wishlistIds.includes(String(p.id))}
              onToggleWishlist={onToggleWishlist} onQuickAdd={quickAddProduct} />)}
          </ScrollView>
        </View>}
        {!filtering && categoryDeals.map((group) => (
          <View key={'category-deals-' + group.category} style={{ marginTop: 16 }}>
            <View style={s.rowB}>
              <Text style={s.h}>Best Deals in {String(group.category).toLowerCase().replace(/\b\w/g, (ch) => ch.toUpperCase())}</Text>
              <TouchableOpacity onPress={() => onCat(group.category)}><Text style={s.link}>Explore →</Text></TouchableOpacity>
            </View>
            <ScrollView horizontal showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ gap: 10, paddingRight: 14, paddingBottom: 4 }}>
              {group.products.map((p) => <ProductTile key={'catdeal-' + p.id} p={p} cardWidth={dealCardWidth} onProduct={onProduct}
                popular={popularProductIds.includes(String(p.id))}
                saved={wishlistIds.includes(String(p.id))} onToggleWishlist={onToggleWishlist} onQuickAdd={quickAddProduct} />)}
            </ScrollView>
          </View>
        ))}

        {alts.length > 0 && (
          <View>
            <Text style={[s.sub, { marginTop: 4, marginBottom: 6 }]}>Out of stock here. Available alternatives:</Text>
            <Text style={[s.h, { marginTop: 2 }]}>You may also like</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between' }}>
              {alts.map((p) => <ProductTile key={'alt' + p.id} p={p} onProduct={onProduct}
                saved={wishlistIds.includes(String(p.id))} onToggleWishlist={onToggleWishlist} onQuickAdd={quickAddProduct} />)}
            </View>
          </View>
        )}
      </View>
      </React.Fragment>)}
      <View style={{ height: 20 }} />
    </ScrollView>
    </Animated.View>
  );
}

// ======================================================================
// BUYER: CATEGORIES (a shop is listed under EVERY category it sells)
// ======================================================================
function Categories({ categories = [], shops = [], onShop, initial, clearInitial, loc }) {
  const [sel, setSel] = useState(() => initial && categories.some((x) => x.k === initial) ? initial : 'For You');
  const [viewportWidth, setViewportWidth] = useState(360);
  const [activeIndex, setActiveIndex] = useState(0);
  const scrollX = useRef(new Animated.Value(0)).current;
  const wheelRef = useRef(null);
  const lastTickIndex = useRef(0);
  const contentAnim = useRef(new Animated.Value(1)).current;
  const dialItems = [{ k: 'For You', ic: 'compass-outline' }, ...categories.map((c) => ({ ...c, k: c.k }))];
  const ITEM_W = 92;
  const SIDE_PADDING = Math.max(0, (viewportWidth - ITEM_W) / 2);

  useEffect(() => {
    if (initial && categories.some((x) => x.k === initial)) setSel(initial);
    else if (sel !== 'For You' && !categories.some((x) => x.k === sel)) setSel('For You');
  }, [initial, categories.map((x) => x.k).join('|')]);

  useEffect(() => {
    contentAnim.setValue(0);
    Animated.timing(contentAnim, { toValue: 1, duration: 320, useNativeDriver: true }).start();
  }, [sel, contentAnim]);

  useEffect(() => {
    const index = Math.max(0, dialItems.findIndex((item) => item.k === sel));
    setActiveIndex(index);
    lastTickIndex.current = index;
    if (wheelRef.current) {
      wheelRef.current.scrollToOffset({ offset: index * ITEM_W, animated: true });
    }
  }, [sel, viewportWidth, dialItems.length]);

  // Keep existing buyer location eligibility and nearest-first shop ordering unchanged.
  const nearbyShops = shopsForBuyerLocation(Array.isArray(shops) ? shops : [], loc);
  const visibleShops = nearbyShops.filter((shop) =>
    sel === 'For You' || shopCats(shop).some((category) => String(category).toLowerCase() === String(sel).toLowerCase())
  );

  const commitWheelSelection = (offsetX) => {
    const index = Math.max(0, Math.min(dialItems.length - 1, Math.round(Number(offsetX || 0) / ITEM_W)));
    setActiveIndex(index);
    const next = dialItems[index] && dialItems[index].k;
    if (next && next !== sel) {
      setSel(next);
      if (clearInitial) clearInitial();
    }
  };

  const goToCategory = (index) => {
    if (!wheelRef.current) return;
    wheelRef.current.scrollToOffset({ offset: index * ITEM_W, animated: true });
  };

  const categoryTint = /sabzi|vegetable/i.test(sel) ? '#55e39a'
    : /phal|fruit/i.test(sel) ? '#ffad55'
    : /dairy|milk/i.test(sel) ? '#68dff5'
    : /bakery/i.test(sel) ? '#d9a477' : '#35d9e8';

  const renderWheelItem = ({ item, index }) => {
    const inputRange = [
      (index - 2) * ITEM_W,
      (index - 1) * ITEM_W,
      index * ITEM_W,
      (index + 1) * ITEM_W,
      (index + 2) * ITEM_W,
    ];
    const translateY = scrollX.interpolate({ inputRange, outputRange: [38, 16, 0, 16, 38], extrapolate: 'clamp' });
    const scale = scrollX.interpolate({ inputRange, outputRange: [0.70, 0.85, 1.25, 0.85, 0.70], extrapolate: 'clamp' });
    const opacity = scrollX.interpolate({ inputRange, outputRange: [0.35, 0.65, 1, 0.65, 0.35], extrapolate: 'clamp' });
    const glow = scrollX.interpolate({ inputRange, outputRange: [0, 0, 1, 0, 0], extrapolate: 'clamp' });
    const rotate = scrollX.interpolate({ inputRange, outputRange: ['12deg', '6deg', '0deg', '-6deg', '-12deg'], extrapolate: 'clamp' });
    const selected = index === activeIndex;
    return (
      <TouchableOpacity activeOpacity={0.82} onPress={() => goToCategory(index)}
        style={{ width: ITEM_W, alignItems: 'center', paddingTop: 14 }}>
        <Animated.View style={{ alignItems: 'center', opacity,
          transform: [{ translateY }, { rotate }, { scale }] }}>
          <View style={{ width: 62, height: 62, borderRadius: 31, backgroundColor: '#10294A',
            borderWidth: 1, borderColor: '#1E4068', alignItems: 'center', justifyContent: 'center' }}>
            <Animated.View pointerEvents="none" style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0,
              borderRadius: 31, borderWidth: 2.5, borderColor: categoryTint,
              backgroundColor: 'rgba(61,220,232,0.12)', opacity: glow,
              shadowColor: categoryTint, shadowOpacity: 0.9, shadowRadius: 14,
              shadowOffset: { width: 0, height: 0 }, elevation: 10 }} />
            <Ionicons name={item.ic || categoryIconName(item.k)} size={27}
              color={selected ? categoryTint : '#c4d9e9'} />
          </View>
          <Text numberOfLines={1} style={{ width: ITEM_W - 6, marginTop: 8, textAlign: 'center',
            fontSize: 12, color: selected ? categoryTint : '#9FB6D1',
            fontWeight: selected ? '900' : '600' }}>{item.k}</Text>
        </Animated.View>
      </TouchableOpacity>
    );
  };

  return (
    <View style={{ flex: 1, backgroundColor: BG }}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 166 }}
        showsVerticalScrollIndicator={false}>
        <Animated.View style={{ paddingHorizontal: 13, paddingTop: 22, paddingBottom: 18,
          opacity: contentAnim, transform: [{ translateY: contentAnim.interpolate({ inputRange: [0, 1], outputRange: [14, 0] }) }] }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
            <View style={{ flex: 1 }}>
              <Text style={{ color: '#f3f7ff', fontSize: 17, fontWeight: '900' }}>
                {sel === 'For You' ? 'Shops Near You' : sel + ' Shops'}
              </Text>
              <Text style={{ color: '#9fc5e7', fontSize: 11, marginTop: 3 }}>
                Nearest shops appear first based on your location
              </Text>
            </View>
            <View style={{ backgroundColor: '#123b70', borderRadius: 14, paddingHorizontal: 11, paddingVertical: 7 }}>
              <Text style={{ color: '#7de3ed', fontSize: 12, fontWeight: '900' }}>
                {visibleShops.length} {visibleShops.length === 1 ? 'Shop' : 'Shops'}
              </Text>
            </View>
          </View>
          {visibleShops.length === 0 ? (
            <View style={{ backgroundColor: '#102b4b', borderRadius: 16, padding: 22, alignItems: 'center',
              borderWidth: 1, borderColor: '#294768' }}>
              <Ionicons name="storefront-outline" size={36} color="#7de3ed" />
              <Text style={{ color: '#f3f7ff', fontSize: 14, fontWeight: '900', marginTop: 10 }}>No shops found</Text>
              <Text style={{ color: '#a9bdd8', fontSize: 12, textAlign: 'center', marginTop: 5 }}>
                Shops selling {sel === 'For You' ? 'nearby' : sel} will appear here.
              </Text>
            </View>
          ) : visibleShops.map((shop) => (
            <ShopCard key={String(shop.id)} x={shop} loc={loc} onPress={() => onShop && onShop(shop, sel)} />
          ))}
        </Animated.View>
      </ScrollView>

      <View onLayout={(event) => {
        const width = Number(event.nativeEvent.layout.width);
        if (width > 0 && width !== viewportWidth) setViewportWidth(width);
      }} style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 154,
        backgroundColor: 'transparent', justifyContent: 'flex-end' }}>
        <Animated.FlatList
          ref={wheelRef}
          data={dialItems}
          horizontal
          renderItem={renderWheelItem}
          keyExtractor={(item) => item.k}
          showsHorizontalScrollIndicator={false}
          snapToInterval={ITEM_W}
          decelerationRate="fast"
          disableIntervalMomentum
          scrollEventThrottle={16}
          onScroll={Animated.event([{ nativeEvent: { contentOffset: { x: scrollX } } }], {
            useNativeDriver: true,
            listener: (event) => {
              const index = Math.max(0, Math.min(dialItems.length - 1,
                Math.round(event.nativeEvent.contentOffset.x / ITEM_W)));
              if (index !== lastTickIndex.current) {
                lastTickIndex.current = index;
                setActiveIndex(index);
                Vibration.vibrate(8);
              }
            },
          })}
          onMomentumScrollEnd={(event) => commitWheelSelection(event.nativeEvent.contentOffset.x)}
          onScrollEndDrag={(event) => {
            if (Math.abs(event.nativeEvent.velocity?.x || 0) < 0.05) {
              commitWheelSelection(event.nativeEvent.contentOffset.x);
            }
          }}
          contentOffset={{ x: Math.max(0, dialItems.findIndex((item) => item.k === sel)) * ITEM_W, y: 0 }}
          contentContainerStyle={{ paddingHorizontal: SIDE_PADDING, paddingTop: 12, paddingBottom: 5 }}
          getItemLayout={(_, index) => ({ length: ITEM_W, offset: ITEM_W * index, index })}
        />
      </View>
    </View>
  );
}

// ======================================================================
// BUYER: quantity sheet
// ======================================================================
function QtySheet({ p, initial, onClose, onAdd }) {
  const [variantId, setVariantId] = useState(p.variant_id || (p.variants || []).find(v => v.active !== false && Number(v.online_qty) > 0)?.id || '');
  const chosenVariant = (p.variants || []).find(v => String(v.id) === String(variantId));
  const item = chosenVariant ? { ...p, price: Number(chosenVariant.price), original_price: chosenVariant.original_price, unit: chosenVariant.unit || item.unit, online_qty: chosenVariant.online_qty, variant_id: chosenVariant.id, variant_label: chosenVariant.variant_label, variant_attributes: chosenVariant.attributes } : p;
  const measure = isMeasure(item.unit) && !item.variant_id;
  const chips = measure ? [0.25, 0.5, 1, 2] : [1, 2, 3, 5];
  const [qty, setQty] = useState(initial || 1);
  const [txt, setTxt] = useState('');
  const [sub, setSub] = useState('g');
  const stock = Number(item.online_qty);
  const pick = (v) => { setQty(v); setTxt(''); };
  const type = (t) => {
    setTxt(t);
    const v = parseFloat(t);
    if (!(v > 0)) { setQty(0); return; }
    if (!measure && !Number.isInteger(v)) { setQty(0); return; }
    setQty(measure && sub === 'g' ? v / 1000 : v);
  };
  const setUnit = (u) => {
    setSub(u);
    const v = parseFloat(txt);
    if (v > 0) setQty(u === 'g' ? v / 1000 : v);
  };
  const ok = qty > 0 && qty <= stock + 1e-9;
  return (
    <Sheet onClose={onClose}>
      <View style={s.rowB}>
        <View style={{ flexDirection: 'row', gap: 12, flex: 1 }}>
          <Photo url={item.image_url} name={item.name} size={72} />
          <View style={{ flex: 1 }}>
            <RNText style={{ fontSize: 18, fontWeight: '800', color: INK }}>{item.name}</RNText>
            {!!p.brand_name && <RNText style={[s.sub, { color: PURPLE, fontWeight: '700' }]}>Brand: {p.brand_name}</RNText>}
            <Text
              style={s.sub}>{money(item.price)} / {unitLabel(item.unit)} · Stock {qtyLabel(stock, item.unit)}</Text>
            {!!p.description && <RNText style={[s.sub, { marginTop: 2 }]} numberOfLines={2}>{p.description}</RNText>}
          </View>
        </View>
        <TouchableOpacity onPress={onClose}><Text style={{ color: MUTE }}>Close</Text></TouchableOpacity>
      </View>
      {!!(p.variants || []).length && <><Text style={[s.h, { marginTop: 14 }]}>Choose variant</Text><View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>{p.variants.filter(v => v.active !== false && Number(v.online_qty) > 0).map(v => <Chip key={v.id} t={v.variant_label + ' · ' + money(v.price)} on={String(variantId) === String(v.id)} onPress={() => { setVariantId(v.id); setQty(1); setTxt(''); }} />)}</View></>}
      <Text style={[s.h, { marginTop: 16 }]}>How much do you need?</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
        {chips.map((c) => <Chip key={c} t={qtyLabel(c, item.unit)} on={!txt && Math.abs(qty - c) < 1e-9} onPress={() => pick(c)} />)}
      </View>
      <Text
        style={[s.sub, { marginVertical: 6 }]}>Or type your own amount{measure ? ' (e.g. 750 g)' : ''}</Text>
      <View style={{ flexDirection: 'row', gap: 10 }}>
        <TextInput
          style={[s.input, { flex: 1, fontSize: 18, fontWeight: '800' }]} value={txt} onChangeText={type} keyboardType={measure ? 'decimal-pad' : 'number-pad'} placeholder={measure ? '750' : '1'} placeholderTextColor="#9aa3b2" />
        {measure && (
          <View style={{ flexDirection: 'row' }}>
            <Chip t={item.unit === 'litre' ? 'ml' : 'g'} on={sub === 'g'} onPress={() => setUnit('g')} />
            <Chip t={item.unit === 'litre' ? 'L' : 'kg'} on={sub === 'kg'} onPress={() => setUnit('kg')} />
          </View>
        )}
      </View>
      <View style={s.totalBox}>
        <View>
          <Text
            style={s.sub}>{qty > 0 ? qtyLabel(qty, item.unit) : '—'} × {money(item.price)}/{unitLabel(item.unit)}</Text>
          <Text style={{ fontSize: 24, fontWeight: '800', color: INK }}>{money(item.price * qty)}</Text>
        </View>
        <Tag t={qty > stock ? 'Not enough stock' : 'In stock'} kind={qty > stock ? 'r' : 'g'} />
      </View>
      <Btn t={ok ? 'Add to cart • ' + money(item.price * qty) : 'Enter a valid amount'} disabled={!ok || ((p.variants || []).length > 0 && !chosenVariant)} onPress={() => onAdd(item, qty)}
        style={{ minHeight: 54 }} />
    </Sheet>
  );
}

function BuyerEventPackages({ shop, onAdd }) {
 const [rows,setRows]=useState([]),[loading,setLoading]=useState(true),[err,setErr]=useState('');
 const [expanded,setExpanded]=useState(null),[choices,setChoices]=useState({});
 useEffect(()=>{let live=true;rpc('get_shop_event_packages',{p_shop_id:shop.id}).then(r=>{if(live)setRows(Array.isArray(r)?r:[]);}).catch(e=>{if(live)setErr(errMsg(e));}).finally(()=>{if(live)setLoading(false);});return()=>{live=false;};},[shop.id]);
 const selected=p=>(p.items||[]).map(x=>{const v=choices[p.id]&&choices[p.id][x.product_id];return {...x,selected:x.compulsory||!v||v.selected!==false,qty:v&&v.qty?Number(v.qty):Number(x.qty||1)};});
 const change=(p,x,patch)=>setChoices(old=>({...old,[p.id]:{...(old[p.id]||{}),[x.product_id]:{selected:x.selected,qty:x.qty,...patch}}}));
 const add=p=>{const chosen=selected(p).filter(x=>x.selected);if(!chosen.length){Alert.alert('Select products','Package se kam se kam ek product select karo.');return;}const unavailable=chosen.find(x=>x.active===false||!Number.isFinite(Number(x.online_qty))||Number(x.online_qty)<=0||Number(x.qty)>Number(x.online_qty));if(unavailable){Alert.alert('Stock not available',Number(unavailable.online_qty)>0?''+unavailable.name+' ka sirf '+unavailable.online_qty+' stock available hai. Quantity kam karo.':unavailable.name+' Out of Stock hai. Is package ko abhi cart mein add nahi kar sakte.');return;}chosen.forEach(x=>{const product={id:x.product_id,name:x.name,category:x.category,image_url:x.image_url,price:Number(x.price),unit:x.unit,online_qty:Number(x.online_qty),active:x.active};onAdd(shop,product,Number(x.qty));});setExpanded(null);Alert.alert('Added to cart','Selected package products cart mein add ho gaye.');};
 return <View style={s.card}><Text style={s.h}>🎉 Event Packages</Text><Text style={s.sub}>Optional bundles for weddings, birthdays, puja and other occasions.</Text>
  {loading&&<SkeletonRows count={2} compact/>}<Msg t={err}/>
  {!loading&&rows.length===0&&!err&&<Text style={s.empty}>No event packages available in this shop yet.</Text>}
  {rows.map(p=>{const items=selected(p),total=items.filter(x=>x.selected).reduce((n,x)=>n+Number(x.price||0)*x.qty,0),open=expanded===p.id;return <View key={p.id} style={{borderTopWidth:1,borderTopColor:LINE,marginTop:12,paddingTop:12}}>
   <TouchableOpacity onPress={()=>setExpanded(open?null:p.id)} style={{flexDirection:'row',alignItems:'center',justifyContent:'space-between'}}><View style={{flex:1}}><RNText style={s.shopN}>{p.title}</RNText><Text style={s.sub}>{p.description||((p.items||[]).length+' package items')}</Text></View><Tag t={open?'Close':'Customize'} kind="b"/></TouchableOpacity>
   <Text style={{color:TEAL,fontWeight:'900',fontSize:16,marginTop:8}}>{p.pricing_mode==='fixed'?'Seller special price: '+money(p.fixed_price):'Current total: '+money(total)}</Text>
   {open&&<View style={{marginTop:8}}>{items.map(x=><View key={x.product_id} style={[s.prow,{borderBottomWidth:1,borderBottomColor:LINE}]}>
    <Photo url={x.image_url} name={x.name} size={46}/><View style={{flex:1}}><RNText style={s.shopN}>{x.name}</RNText><Text style={s.sub}>{money(x.price)} · {x.compulsory?'Compulsory':'Optional'} · {Number(x.online_qty)>0&&x.active!==false?'Stock '+x.online_qty:'Out of Stock'}</Text></View>
    {x.compulsory?<Tag t="Required" kind="y"/>:<TouchableOpacity onPress={()=>change(p,x,{selected:!x.selected})}><Tag t={x.selected?'Remove':'Add'} kind={x.selected?'r':'g'}/></TouchableOpacity>}
    {x.selected&&<View style={{flexDirection:'row',alignItems:'center',gap:6}}><TouchableOpacity onPress={()=>change(p,x,{qty:Math.max(1,x.qty-1)})}><Text style={{fontSize:20,color:BLUE}}>−</Text></TouchableOpacity><Text style={{fontWeight:'800',color:INK}}>{x.qty}</Text><TouchableOpacity disabled={Number(x.online_qty)<=x.qty||x.active===false} onPress={()=>change(p,x,{qty:Math.min(Number(x.online_qty||0),x.qty+1)})}><Text style={{fontSize:20,color:Number(x.online_qty)<=x.qty||x.active===false?MUTE:BLUE}}>+</Text></TouchableOpacity></View>}
   </View>)}
   <View style={s.totalBox}><Text style={s.label}>Selected items total</Text><RNText style={{fontWeight:'900',color:INK}}>{money(total)}</RNText></View>
   {p.pricing_mode==='fixed'?<Text style={s.sub}>Special-price ordering will be enabled after secure package checkout is connected.</Text>:<Btn t="Add selected items to cart" onPress={()=>add(p)} disabled={!items.some(x=>x.selected)||items.some(x=>x.selected&&(x.active===false||Number(x.online_qty)<=0||Number(x.qty)>Number(x.online_qty)))||!shop.is_open}/>}
   </View>}
  </View>;})}
 </View>;
}

// ======================================================================
// BUYER: SHOP PAGE (with product photos and customer reviews)
// ======================================================================
function ShopScreen({ shop, focusId, categoryFilter, cart, onBack, onAdd, onCart, profile, session, needLogin, wishlistIds = [], onToggleWishlist }) {
  const [ps, setPs] = useState([]);
  const [showTransactions, setShowTransactions] = useState(false);
  const [ld, setLd] = useState(true);
  const [err, setErr] = useState('');
  const [cat, setCat] = useState(categoryFilter || 'All');
  const [productCatFilter, setProductCatFilter] = useState('all');
  const [productCategoryRows, setProductCategoryRows] = useState([]);
  const [q, setQ] = useState('');
  const [lo, setLo] = useState('');
  const [hi, setHi] = useState('');
  const [sheet, setSheet] = useState(null);
  const [shopSection, setShopSection] = useState('products');
  const [scrolled, setScrolled] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [khataOpen, setKhataOpen] = useState(false);
  const shopScrollRef = useRef(null);
  const miniHeaderAnim = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(miniHeaderAnim, { toValue: scrolled ? 1 : 0, duration: 220, useNativeDriver: true }).start();
  }, [scrolled, miniHeaderAnim]);

  useEffect(() => {
    api('/rest/v1/products?shop_id=eq.' + shop.id + '&active=eq.true&select=*&order=name')
      .then(async (r) => {
        const rows = Array.isArray(r) ? r : [];
        let withVariants = rows;
        if (rows.length) {
          try {
            const ids = rows.map(x => x.id).join(',');
            const vs = await api('/rest/v1/product_variants?product_id=in.(' + ids + ')&active=eq.true&select=id,product_id,variant_label,attributes,unit,price,original_price,online_qty,active&order=created_at.asc');
            withVariants = rows.map(x => ({ ...x, variants: (vs || []).filter(v => String(v.product_id) === String(x.id)) }));
          } catch (e) { withVariants = rows; }
        }
        setPs(withVariants);
        if (focusId) {
          const focusedProduct = withVariants.find((x) => String(x.id) === String(focusId));
          if (focusedProduct) setSheet(focusedProduct);
        }
      })
      .catch((e) => setErr(errMsg(e))).finally(() => setLd(false));
  }, [shop.id, focusId]);

  useEffect(() => {
    let live = true;
    const parentIds = [...new Set((ps || []).map(p => p.shop_category_id).filter(Boolean))];
    if (!parentIds.length) { setProductCategoryRows([]); setProductCatFilter('all'); return undefined; }
    api('/rest/v1/product_categories?select=id,name,shop_category_id,icon_name,image_url&shop_category_id=in.(' + parentIds.map(encodeURIComponent).join(',') + ')&is_active=eq.true&order=sort_order.asc,name.asc')
      .then(rows => { if (live) setProductCategoryRows(Array.isArray(rows) ? rows : []); })
      .catch(e => { if (live) setErr(errMsg(e)); });
    return () => { live = false; };
  }, [ps]);

  const cats = ['All', ...SHOP_CATS.filter((c) => ps.some((p) => normalizeCategoryName(p.category) === c))];
  const list = ps.filter((p) =>
    (categoryFilter ? String(normalizeCategoryName(p.category)).toLowerCase() === String(categoryFilter).toLowerCase() : (cat === 'All' || normalizeCategoryName(p.category) === cat)) &&
    (productCatFilter === 'all' || String(p.product_category_id || '') === String(productCatFilter)) &&
    (!q || matchText((p.name || '') + ' ' + (p.category || '') + ' ' + (productCategoryRows.find(x => String(x.id) === String(p.product_category_id))?.name || ''), q)) &&
    (!lo || p.price >= Number(lo)) && (!hi || p.price <= Number(hi))
  );
  const categoryGroups = Array.from(list.reduce((map, p) => {
    const meta = productCategoryRows.find(x => String(x.id) === String(p.product_category_id));
    const key = meta ? String(meta.id) : 'legacy:' + String(p.category || 'Uncategorised');
    if (!map.has(key)) map.set(key, { name: meta?.name || p.category || 'Uncategorised', products: [] });
    map.get(key).products.push(p);
    return map;
  }, new Map()).values());
  const mine = cart && cart.shops && cart.shops[shop.id] ? cart.shops[shop.id].items : {};
  const cnt = Object.keys(mine).length;
  const tot = Object.values(mine).reduce((t, i) => t + i.p.price * i.qty, 0);

  if (showTransactions) return <BuyerShopTransactions shop={shop} session={session} needLogin={needLogin} onBack={() => setShowTransactions(false)} />;

  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        ref={shopScrollRef}
        keyboardShouldPersistTaps="handled"
        style={{ backgroundColor: BG }}
        scrollEventThrottle={16}
        onScroll={(e) => {
          const next = e.nativeEvent.contentOffset.y > 145;
          setScrolled((prev) => prev === next ? prev : next);
        }}>
        <View style={[s.head, { paddingBottom: 18 }]}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <TouchableOpacity onPress={onBack}><Text style={{ color: '#cfdcf7', fontSize: 16 }}>← Back</Text></TouchableOpacity>
            <TouchableOpacity onPress={() => setMenuOpen(true)} style={{ width: 40, height: 38, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.12)' }}>
              <RNText style={{ color: '#fff', fontSize: 25, lineHeight: 28 }}>⋮</RNText>
            </TouchableOpacity>
          </View>
          <View style={{ flexDirection: 'row', gap: 14, alignItems: 'center', marginTop: 12 }}>
            <Photo url={shop.photo_url} name={shop.name} size={86} round />
            <View style={{ flex: 1 }}>
              <RNText style={{ color: '#fff', fontSize: 21, fontWeight: '800' }}>{shop.name}</RNText>
              <RNText
                style={{ color: '#fff', marginTop: 3 }}>★ {shop.rating > 0 ? shop.rating + ' (' + shop.rating_count + ')' : trs('New')}</RNText>
              <Text style={{ color: '#cfdcf7', marginTop: 2 }}>{catLabel(shop)} · {shop.area}</Text>
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 6, alignItems: 'center' }}>
                <Tag t={shop.is_open ? '● Open' : '● Closed'} kind={shop.is_open ? 'g' : 'r'} />
                <TouchableOpacity onPress={() => callPhone(shop.phone)}>
                  <RNText style={{ color: '#cfdcf7', fontSize: 12 }}>📞 {shop.phone}</RNText>
                </TouchableOpacity>
              </View>
            </View>
          </View>
          {!!shop.offer && <RNText style={{ color: '#fff', marginTop: 10 }}>🎁 {shop.offer}</RNText>}
          {cnt > 0 && <TouchableOpacity onPress={onCart} activeOpacity={0.88}
            style={{ marginTop: 14, backgroundColor: '#20c5d8', borderRadius: 15, minHeight: 48, paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', shadowColor: '#20c5d8', shadowOpacity: 0.24, shadowRadius: 8, shadowOffset: { width: 0, height: 3 }, elevation: 4 }}>
            <RNText style={{ color: '#06213d', fontWeight: '900', fontSize: 13 }}>🛒 {cnt} {cnt === 1 ? 'item' : 'items'} · {money(tot)}</RNText>
            <RNText style={{ color: '#06213d', fontWeight: '900', fontSize: 14 }}>View Cart →</RNText>
          </TouchableOpacity>}
        </View>
        {!shop.is_open && <Msg t="The shop is closed right now." />}

        <View style={[s.card,{flexDirection:"row",gap:8}]}>
          <Btn small kind={shopSection==="products"?"b":"o"} t="Products" onPress={()=>setShopSection("products")}/>
          <Btn small kind={shopSection==="packages"?"b":"o"} t="Packages" onPress={()=>setShopSection("packages")}/>
        </View>
        {shopSection === "products" ? <>
        <View style={s.card}>
          <TextInput
            style={s.input} placeholder="Search in this shop" placeholderTextColor="#9aa3b2" value={q} onChangeText={setQ} />
          {categoryFilter ? (
            <View style={{ marginBottom: 10, alignSelf: 'flex-start' }}><Chip t={categoryFilter} on /></View>
          ) : (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 10 }}>
              {cats.map((c) => <Chip key={c} t={c} on={cat === c} onPress={() => setCat(c)} />)}
            </ScrollView>
          )}
          <Text style={s.label}>Product Category</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 10 }}>
            <Chip t="All Product Categories" on={productCatFilter === 'all'} onPress={() => setProductCatFilter('all')} />
            {productCategoryRows.filter(x => !categoryFilter || ps.some(p => String(p.shop_category_id) === String(x.shop_category_id) && normalizeCategoryName(p.category) === normalizeCategoryName(categoryFilter))).map(row => <Chip key={row.id} t={row.name} on={String(productCatFilter) === String(row.id)} onPress={() => setProductCatFilter(row.id)} />)}
          </ScrollView>
          <Text style={s.label}>Price range (₹)</Text>
          <View style={{ flexDirection: 'row', gap: 10, alignItems: 'center' }}>
            <TextInput
              style={[s.input, { flex: 1, marginBottom: 0 }]} placeholder="Min" placeholderTextColor="#9aa3b2" value={lo} onChangeText={setLo} keyboardType="number-pad" />
            <Text style={{ color: MUTE }}>–</Text>
            <TextInput
              style={[s.input, { flex: 1, marginBottom: 0 }]} placeholder="Max" placeholderTextColor="#9aa3b2" value={hi} onChangeText={setHi} keyboardType="number-pad" />
          </View>
        </View>

        <View style={s.card}>
          <Text style={s.h}>Products by Category ({list.length})</Text>
          {ld && <SkeletonRows count={3} compact />}
          <Msg t={err} />
          {!ld && list.length === 0 && !err && <Text style={s.empty}>No products found.</Text>}
          {categoryGroups.map((group) => (
            <View key={group.name} style={{ marginTop: 12 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8, paddingBottom: 7, borderBottomWidth: 1, borderBottomColor: LINE }}>
                <RNText style={{ color: INK, fontSize: 16, fontWeight: '900' }}>{group.name}</RNText>
                <Tag t={String(group.products.length) + ' products'} kind="b" />
              </View>
              {group.products.map((p) => {
            const inCart = Object.values(mine).find(i => String(i.p.id) === String(p.id));
            const hasVariants = (p.variants || []).length > 0;
            const variantStock = hasVariants ? p.variants.filter(v => v.active !== false).reduce((n,v) => n + Number(v.online_qty || 0), 0) : Number(p.online_qty);
            const displayPrice = hasVariants ? Math.min(...p.variants.filter(v => v.active !== false && Number(v.online_qty) > 0).map(v => Number(v.price))) : Number(p.price);
            const out = hasVariants ? variantStock <= 0 : Number(p.online_qty) <= 0;
            const lowS = !out && (hasVariants ? variantStock <= Number(p.low_alert || 5) : Number(p.online_qty) <= Number(p.low_alert || 5));
            const op = Number(p.original_price || 0);
            return (
              <View key={p.id} style={s.prow}>
                <Photo url={p.image_url} name={p.name} size={68} />
                <View style={{ flex: 1 }}>
                  <RNText style={s.shopN}>{p.name}</RNText>
                  <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                    <RNText style={{ color: '#f3f7ff', fontWeight: '800' }}>{hasVariants ? 'From ' : ''}{money(Number.isFinite(displayPrice) ? displayPrice : p.price)} / {unitLabel(p.unit)}</RNText>
                    {isProductDealLive(p) && <Tag t={productDiscountPercent(p) + '% OFF'} kind="r" sm />}
                  </View>
                  {op > Number(p.price) && <RNText style={[s.sub, { textDecorationLine: 'line-through' }]}>{money(op)}</RNText>}
                  {SHOP_CATS.includes(p.category) ? <RNText style={s.sub}>{p.category}</RNText> : null}
                  {out && <Tag t="Out of stock" kind="r" />}
                  {hasVariants && <Text style={s.sub}>{p.variants.filter(v => v.active !== false && Number(v.online_qty) > 0).length + ' variants available'}</Text>}
                  {lowS && !hasVariants && <Tag t={'Only ' + qtyLabel(Number(p.online_qty), p.unit) + ' left'} kind="y" />}
                </View>
                <TouchableOpacity onPress={() => Share.share({ message: 'Check out ' + p.name + ' on NearKart.\nhttps://sssushilkurout-star.github.io/newv1/?shop=' + encodeURIComponent(String(p.shop_id || shop.id)) + '&product=' + encodeURIComponent(String(p.id)) })} hitSlop={8}
                  style={{ width: 38, height: 36, alignItems: 'center', justifyContent: 'center' }}>
                  <RNText style={{ fontSize: 17, color: '#72e4f3', fontWeight: '900' }}>↗</RNText>
                </TouchableOpacity>
                <TouchableOpacity onPress={() => onToggleWishlist && onToggleWishlist(p)} hitSlop={8}
                  style={{ width: 34, height: 36, alignItems: 'center', justifyContent: 'center' }}>
                  <RNText style={{ fontSize: 21, color: wishlistIds.includes(String(p.id)) ? '#e83e62' : '#8290a5' }}>
                    {wishlistIds.includes(String(p.id)) ? '♥' : '♡'}
                  </RNText>
                </TouchableOpacity>
                {out ? <Btn small kind="x" t="Out of stock" disabled /> :
                  inCart ? <Btn small kind="o" t={qtyLabel(inCart.qty, p.unit) + ' ✎'} onPress={() => setSheet(p)} /> :
                    <Btn small t="Add" onPress={() => setSheet(p)} disabled={!shop.is_open} />}
              </View>
            );

              })}
            </View>
          ))}
        </View>

        </> : <BuyerEventPackages shop={shop} onAdd={onAdd} />}
        <View style={{ height: 90 }} />
      </ScrollView>

      <Animated.View pointerEvents={scrolled ? 'auto' : 'none'} style={{ opacity: miniHeaderAnim, transform: [{ translateY: miniHeaderAnim.interpolate({ inputRange: [0, 1], outputRange: [-18, 0] }) }], position: 'absolute', top: 0, left: 0, right: 0, zIndex: 20, elevation: 12, backgroundColor: DARK, paddingTop: (Platform.OS === 'android' ? (StatusBar.currentHeight || 24) : 10) + 5, paddingHorizontal: 14, paddingBottom: 10, borderBottomLeftRadius: 16, borderBottomRightRadius: 16, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <TouchableOpacity onPress={() => shopScrollRef.current && shopScrollRef.current.scrollTo({ y: 0, animated: true })} style={{ flexDirection: 'row', alignItems: 'center', flex: 1, gap: 10 }}>
            <Photo url={shop.photo_url} name={shop.name} size={40} round />
            <View style={{ flex: 1 }}>
              <RNText numberOfLines={1} style={{ color: '#fff', fontWeight: '900', fontSize: 15 }}>{shop.name}</RNText>
              <RNText style={{ color: '#cfdcf7', fontSize: 11 }}>Tap to view shop details</RNText>
            </View>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => setMenuOpen(true)} style={{ width: 38, height: 38, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.12)' }}>
            <RNText style={{ color: '#fff', fontSize: 25 }}>⋮</RNText>
          </TouchableOpacity>
        </Animated.View>
      <Modal visible={menuOpen} transparent animationType="fade" onRequestClose={() => setMenuOpen(false)}>
        <TouchableOpacity activeOpacity={1} onPress={() => setMenuOpen(false)} style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.55)', justifyContent: 'flex-start', alignItems: 'flex-end', paddingTop: (Platform.OS === 'android' ? (StatusBar.currentHeight || 24) : 35) + 52, paddingHorizontal: 14 }}>
          <View style={{ width: 245, backgroundColor: SURFACE, borderRadius: 16, padding: 8, borderWidth: 1, borderColor: LINE }}>
            <TouchableOpacity onPress={() => { setMenuOpen(false); setKhataOpen(true); }} style={{ padding: 14 }}>
              <RNText style={{ color: INK, fontWeight: '800', fontSize: 15 }}>📒  Apply for Khata</RNText>
            </TouchableOpacity>
            <View style={{ height: 1, backgroundColor: LINE }} />
            <TouchableOpacity onPress={() => { setMenuOpen(false); setShowTransactions(true); }} style={{ padding: 14 }}>
              <RNText style={{ color: INK, fontWeight: '800', fontSize: 15 }}>🧾  My Transactions</RNText>
            </TouchableOpacity>
            <View style={{ height: 1, backgroundColor: LINE }} />
            <TouchableOpacity onPress={() => { setMenuOpen(false); if (shop.phone) callPhone(shop.phone); else Alert.alert('Shop Contact', 'Phone number is not available.'); }} style={{ padding: 14 }}>
              <RNText style={{ color: INK, fontWeight: '800', fontSize: 15 }}>📞  Shop Contact</RNText>
            </TouchableOpacity>
          </View>
        </TouchableOpacity>
      </Modal>
      <Modal visible={khataOpen} transparent animationType="slide" onRequestClose={() => setKhataOpen(false)}>
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.62)', justifyContent: 'center', padding: 14 }}>
          <View style={{ backgroundColor: BG, borderRadius: 22, paddingVertical: 8, maxHeight: '78%' }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingTop: 10 }}>
              <RNText style={{ color: '#fff', fontSize: 17, fontWeight: '900' }}>Shop Khata</RNText>
              <TouchableOpacity onPress={() => setKhataOpen(false)}><RNText style={{ color: '#fff', fontSize: 15 }}>✕</RNText></TouchableOpacity>
            </View>
            <ScrollView keyboardShouldPersistTaps="handled"><KhataApply shop={shop} profile={profile} /></ScrollView>
          </View>
        </View>
      </Modal>
      {sheet && (
        <QtySheet
          p={sheet}
          initial={mine[sheet.id] ? mine[sheet.id].qty : undefined}
          onClose={() => setSheet(null)}
          onAdd={(p, qty) => { onAdd(shop, p, qty); setSheet(null); }}
        />
      )}
    </View>
  );
}

// Catch buyer shop-screen render errors so one bad shop record/component
// cannot terminate the whole Android app. The user can safely return and
// the underlying error is logged for diagnosis.
class ShopScreenErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error, info) {
    console.error('NearKart ShopScreen crashed:', error, info && info.componentStack);
  }
  render() {
    if (this.state.error) {
      return (
        <View style={{ flex: 1, backgroundColor: BG, justifyContent: 'center', padding: 24 }}>
          <Text style={{ color: '#fff', fontSize: 20, fontWeight: '800', marginBottom: 10 }}>Shop could not be opened</Text>
          <Text selectable style={{ color: '#cfdcf7', marginBottom: 18 }}>{String(this.state.error.message || this.state.error)}</Text>
          <TouchableOpacity onPress={this.props.onBack} style={{ backgroundColor: TEAL, padding: 15, borderRadius: 12, alignItems: 'center' }}>
            <Text style={{ color: '#06213d', fontWeight: '900' }}>Back to Categories</Text>
          </TouchableOpacity>
        </View>
      );
    }
    return this.props.children;
  }
}

// ======================================================================
// BUYER: transactions with one particular shop (existing payment records)
// ======================================================================
function TransactionCard({ o, seller }) {
  const [pinfo] = useOrderPay(o);
  const upi = o.pay === 'upi';
  const paid = upi && isPaid(pinfo.status || o.payment_status);
  const rejected = upi && isRejectedPay(pinfo.status || o.payment_status);
  const items = o.order_items || [];
  return (
    <View style={s.card}>
      <View style={s.rowB}>
        <View style={{ flex: 1 }}><RNText style={s.shopN}>{orderNo(o)}</RNText><RNText style={s.sub}>{when(o.created_at)}</RNText></View>
        <Text style={s.price}>{money(o.total)}</Text>
      </View>
      {seller && <View style={{ marginTop: 9, padding: 10, borderRadius: 12, backgroundColor: BG }}><RNText style={s.shopN}>{o.customer_name || 'Buyer'}</RNText>{!!o.phone && <RNText style={s.sub}>{o.phone}</RNText>}</View>}
      <View style={{ marginTop: 8 }}>{items.map((it, i) => <View key={String(it.id || it.product_id || i)} style={[s.rowB, { paddingVertical: 5 }]}><View style={{ flex: 1 }}><RNText style={{ color: INK, fontWeight: '700' }}>{it.name || 'Product'}</RNText>{!!(it.variant_snapshot && it.variant_snapshot.label) && <RNText style={[s.sub, { color: BLUE }]}>{it.variant_snapshot.label}</RNText>}<RNText style={s.sub}>{qtyLabel(Number(it.qty || 0), it.unit || 'piece')} × {money(Number(it.price || 0))}</RNText></View><RNText style={s.price}>{money(Number(it.price || 0) * Number(it.qty || 0))}</RNText></View>)}</View>
      <View style={{ borderTopWidth: 1, borderTopColor: LINE, marginTop: 8, paddingTop: 10 }}>
        <View style={s.rowB}><Text style={s.sub}>Payment mode</Text><RNText style={{ color: INK, fontWeight: '800' }}>{upi ? 'Online · UPI' : o.pay === 'khata' ? 'Khata · Offline credit' : 'Offline · Cash / COD'}</RNText></View>
        {upi && <><View style={[s.rowB, { marginTop: 7 }]}><Text style={s.sub}>UTR number</Text><RNText selectable style={{ color: INK, fontWeight: '800' }}>{pinfo.utr || 'Not submitted'}</RNText></View><View style={[s.rowB, { marginTop: 7 }]}><Text style={s.sub}>Payment status</Text>{paid ? <Tag t="Confirmed" kind="g" /> : rejected ? <Tag t="Not received" kind="r" /> : <Tag t="Pending verification" kind="y" />}</View></>}
        {!upi && <View style={[s.rowB, { marginTop: 7 }]}><Text style={s.sub}>Payment status</Text><Tag t={o.pay === 'khata' ? 'Added to Khata' : 'Cash on delivery'} kind="b" /></View>}
      </View>
    </View>
  );
}

function BuyerShopTransactions({ shop, session, needLogin, onBack }) {
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const load = useCallback(() => {
    if (!session) { setOrders([]); return; }
    setLoading(true); setErr('');
    rpc('get_my_orders_paginated', { p_limit: 100, p_offset: 0 })
      .then((r) => setOrders(unwrapList(r).map(normOrder).filter((o) => String(o.shop_id) === String(shop.id))))
      .catch((e) => setErr(errMsg(e))).finally(() => setLoading(false));
  }, [session, shop.id]);
  useEffect(() => { load(); }, [load]);
  return (
    <View style={{ flex: 1, backgroundColor: BG }}>
      <Head title="My Transactions" sub={shop.name + ' · Your order history'} color={TEAL} onBack={onBack} right={<TouchableOpacity onPress={load}><Text style={{ color: '#fff', fontWeight: '800' }}>↻</Text></TouchableOpacity>} />
      {!session ? <View style={s.card}><Text style={s.empty}>Login to see your transactions with this shop.</Text><Btn t="Login" onPress={needLogin} /></View> :
        <ScrollView style={{ flex: 1 }} refreshControl={<RefreshControl refreshing={loading} onRefresh={load} />}>
          <Msg t={err} />
          {loading && orders.length === 0 && <SkeletonRows count={3} compact />}
          {!loading && !err && orders.length === 0 && <Text style={s.empty}>No transactions with this shop yet.</Text>}
          {orders.map((o) => <TransactionCard key={o.id} o={o} seller={false} />)}
          <View style={{ height: 24 }} />
        </ScrollView>}
    </View>
  );
}

// ======================================================================
// BUYER: UPI payment box (shop QR code + UPI ID + UTR number)
// ======================================================================
function UpiPayBox({ shop, total, info, loading, err, utr, setUtr }) {
  const upi = info && info.upi_id ? String(info.upi_id) : '';
  const qr = info && info.qr_url ? String(info.qr_url) : '';
  const has = !!upi || !!qr;
  return (
    <View style={{ marginTop: 10 }}>
      {loading && <SkeletonRows count={2} compact />}
      <Msg t={err} />
      {!loading && !err && !has && (
        <Msg t="This shop has not added UPI details yet. Please choose Cash on Delivery." />
      )}
      {!loading && !err && has && (
        <View style={{ backgroundColor: BG, borderRadius: 16, padding: 14, borderWidth: 1, borderColor: LINE,
          alignItems: 'center' }}>
          <Text style={s.shopN}>Pay with UPI</Text>
          <RNText style={[s.sub, { marginTop: 2 }]}>{'Pay ' + money(total) + ' to ' + shop.name}</RNText>
          {!!qr && <View style={{ marginTop: 12 }}><QrImage url={qr} /></View>}
          {!!upi && (
            <View style={{ marginTop: 12, alignItems: 'center' }}>
              <Text style={s.sub}>UPI ID</Text>
              <RNText selectable style={{ fontSize: 17, fontWeight: '800', color: INK, marginTop: 2 }}>{upi}</RNText>
              <Btn small kind="o" t="Open UPI app" onPress={() => openUpi(upi, shop.name, total)}
                style={{ marginTop: 8 }} />
            </View>
          )}
          <Text style={[s.sub, { marginTop: 12, textAlign: 'center' }]}>After paying, enter the 12-digit UTR / transaction number below.</Text>
        </View>
      )}
      {!loading && !err && has && (
        <View style={{ marginTop: 10 }}>
          <Field label="UTR number (12 digits)" value={utr} onChangeText={(v) => setUtr(String(v).replace(/\D/g, ''))}
            keyboardType="number-pad" maxLength={12} placeholder="123456789012" />
        </View>
      )}
    </View>
  );
}


// ======================================================================
// BUYER: CART + CHECKOUT  (place_order RPC)
// ======================================================================
// Khata checkout visibility is shop-specific: show only an approved account
// with an active credit limit and positive available credit. A zero old balance
// is valid; it must NOT hide Khata when the seller has approved a credit limit.
function khataUsable(a) {
  if (!a || typeof a !== 'object') return false;
  if (String(a.status || '').trim().toLowerCase() !== 'approved') return false;
  if (a.blocked === true || a.is_blocked === true || a.suspended === true) return false;
  if (a.credit_limit === null || a.credit_limit === undefined || a.credit_limit === '') return false;
  const lim = Number(a.credit_limit), bal = Number(a.balance || 0);
  const expiry = a.credit_limit_expires_at ? new Date(a.credit_limit_expires_at).getTime() : 0;
  const available = Number(a.available_credit !== undefined ? a.available_credit : (lim - bal));
  return Number.isFinite(lim) && lim > 0 && Number.isFinite(bal) &&
    Number.isFinite(available) && available > 0.005 &&
    a.limit_expired !== true && expiry > Date.now();
}
// Keep recently fetched shop delivery fees in memory so revisiting the cart
// does not block checkout on the same network request every time.
const DELIVERY_FEES_CACHE = new Map();
const DELIVERY_FEES_CACHE_TTL = 2 * 60 * 1000;

function CartScreen({ cart, setCart, session, needLogin, onDone, profile, setProfile, syncProfile, shopGroups = [], onSelectShop, loc, onLocFresh, onOpenLocation }) {
  const [showFeeInfo, setShowFeeInfo] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [dtype, setDtype] = useState('delivery'); // 'delivery' | 'pickup'
  const [pay, setPay] = useState('cod');   
  const [deliveryFees, setDeliveryFees] = useState(() => {
    const cached = cart?.shop?.id ? DELIVERY_FEES_CACHE.get(String(cart.shop.id)) : null;
    return cached?.rows || [];
  });
  const [feesLoading, setFeesLoading] = useState(() => {
    const cached = cart?.shop?.id ? DELIVERY_FEES_CACHE.get(String(cart.shop.id)) : null;
    return !cached;
  });
  const [feesError, setFeesError] = useState('');
  const [feesFor, setFeesFor] = useState(() => {
    const cached = cart?.shop?.id ? DELIVERY_FEES_CACHE.get(String(cart.shop.id)) : null;
    return cached ? cart.shop.id : null;
  });   // shop id the loaded fees belong to
  const [feesTick, setFeesTick] = useState(0);    // bump to retry loading the fees
  const [utr, setUtr] = useState('');
  const [pinfo, setPinfo] = useState(null);
  const [ploading, setPloading] = useState(false);
  const [perr, setPerr] = useState('');
  const [kacc, setKacc] = useState(null);          // this shop's usable (approved, not blocked) khata account of the buyer; null = Khata hidden
  const [kLoading, setKLoading] = useState(false); // latest Khata credit is being fetched
  const lock = useRef(false);                      // blocks double taps / duplicate submissions
  const shopId = cart && cart.shop ? cart.shop.id : null;
  useEffect(() => {
    let dead = false;
    if (!shopId) {
      setDeliveryFees([]); setFeesError(''); setFeesFor(null); setFeesLoading(false);
      return undefined;
    }
    const key = String(shopId);
    const cached = DELIVERY_FEES_CACHE.get(key);
    const cacheFresh = !!(cached && Date.now() - cached.savedAt < DELIVERY_FEES_CACHE_TTL);
    if (cached) {
      // Render the known fee immediately; refresh quietly in the background.
      setDeliveryFees(cached.rows);
      setFeesFor(shopId);
      setFeesError('');
      setFeesLoading(false);
    } else {
      setDeliveryFees([]);
      setFeesFor(null);
      setFeesLoading(true);
      setFeesError('');
    }
    if (cacheFresh && feesTick === 0) return () => { dead = true; };
    newRpc('shop_fees_get', { p_shop_id: shopId })
      .then((r) => {
        const rows = unwrapList(r);
        DELIVERY_FEES_CACHE.set(key, { rows, savedAt: Date.now() });
        if (!dead) { setDeliveryFees(rows); setFeesFor(shopId); setFeesError(''); }
      })
      .catch((e) => { if (!dead && !cached) setFeesError(errMsg(e)); })
      .finally(() => { if (!dead) setFeesLoading(false); });
    return () => { dead = true; };
  }, [shopId, feesTick]);
  // Read the current shop's account directly. This prevents another shop's
  // application/status from affecting checkout for the shop currently in cart.
  const loadKhata = useCallback(async () => {
    if (!session || !shopId) return null;
    const r = await newRpc('khata_my_status', { p_shop_id: shopId });
    const row = Array.isArray(r) ? r[0] : r;
    if (!row || typeof row !== 'object') return null;
    const account = { ...row, shop_id: shopId };
    return khataUsable(account) ? account : null;
  }, [session, shopId]);
  // shop QR code + UPI ID (only when the buyer chooses UPI)
  useEffect(() => {
    if (pay !== 'upi' || !shopId) return undefined;
    let dead = false;
    setPloading(true); setPerr(''); setPinfo(null);
    rpc('get_shop_payment', { p_shop_id: shopId })
      .then((r) => {
        const x = Array.isArray(r) ? r[0] : r;
        if (!dead) setPinfo(x && typeof x === 'object' ? x : null);
      })
      .catch((e) => { if (!dead) setPerr(errMsg(e)); })
      .finally(() => { if (!dead) setPloading(false); });
    return () => { dead = true; };
  }, [pay, shopId]);
  useEffect(() => {
    let dead = false;
    setKacc(null); setKLoading(true);
    loadKhata().then((a) => { if (!dead) setKacc(a); }).catch(() => { if (!dead) setKacc(null); }).finally(() => { if (!dead) setKLoading(false); });
    return () => { dead = true; };
  }, [loadKhata]);
  // re-read the latest credit (called when the buyer taps Khata); on any failure Khata is hidden (fail closed)
  const refreshKhata = () => {
    setKLoading(true);
    loadKhata().then((a) => setKacc(a)).catch(() => setKacc(null)).finally(() => setKLoading(false));
  };
  // if Khata is not (or no longer) available for this shop, never keep it selected
  useEffect(() => { if (pay === 'khata' && !kacc) setPay('cod'); }, [pay, kacc]);
  const items = cart && cart.items ? Object.values(cart.items) : [];
  if (!items.length) {
    return (
      <View style={{ flex: 1, backgroundColor: BG }}>
        <Head title="Cart" color={GREEN} />
        <RNText style={{ fontSize: 60, textAlign: 'center', marginTop: 40 }}>🛒</RNText>
        <Text style={s.empty}>Your cart is empty.{'\n'}Open a shop and add products.</Text>
      </View>
    );
  }
  const total = items.reduce((t, i) => t + Math.round(i.p.price * i.qty * 100) / 100, 0);
  const kLimit = Number((kacc && kacc.credit_limit) || 0);
  const kUsed = Number((kacc && kacc.balance) || 0);
  const kAvail = Math.max(0, kLimit - kUsed);
  const deliverySlot = 'GPS distance';
  const shopFeeKnown = true;
  const addressForFee = String(profile.address || '') + '\nPIN Code: ' + String(profile.pincode || (loc && loc.pincode) || '');
  const gpsDistanceKm = dtype === 'delivery' ? shopDistanceKm(cart.shop, loc) : 0;
  let feeState = 'ok', deliveryFee = 0, feeNote = '', feeBad = '';
  if (dtype === 'pickup') feeState = 'pickup';
  else if (!Number.isFinite(gpsDistanceKm) || gpsDistanceKm < 0) { feeState = 'error'; feeBad = !hasValidGps(loc) ? trs('Please enable your location to continue.') : 'Shop location is not available yet. Please contact the shop.'; }
  else if (!cart.shop || cart.shop.delivery_enabled === false) { feeState = 'error'; feeBad = 'This shop is not accepting home delivery. Choose Pickup.'; }
  else if (feesLoading || feesFor !== shopId) { feeState = 'loading'; feeBad = trs('Seller delivery charges load ho rahe hain'); }
  else if (feesError) { feeState = 'error'; feeBad = trs('Seller delivery charges load nahi ho paaye. Retry karein.'); }
  else {
    deliveryFee = deliveryFeeForLocation(cart.shop, deliveryFees, addressForFee, loc);
    if (!Number.isFinite(deliveryFee)) { feeState = 'error'; feeBad = 'Delivery fee calculate nahi ho paayi.'; }
    else feeNote = gpsDistanceKm.toFixed(2) + ' km GPS distance';
  }
  const feeUnknown = false;
  const orderTotal = Math.round((total + deliveryFee) * 100) / 100;
  const canPlace = feeState === 'pickup' || feeState === 'ok';
  const areaList = deliveryFees.map((x) => x.area).filter(Boolean).join(', ');
  const kOk = kAvail > 0.005 && orderTotal <= kAvail + 0.005; // zero credit or less than the order total (incl. delivery) -> not OK
  const remove = (id) => {
    const n = { ...cart.items }; delete n[id];
    setCart(Object.keys(n).length ? { ...cart, items: n } : null);
  };
  const changeQty = (item, delta) => {
    const nextQty = Number(item.qty || 0) + delta;
    if (nextQty <= 0) { remove(item.cartKey || item.p.id); return; }
    if (Number(item.p.online_qty) > 0 && nextQty > Number(item.p.online_qty)) return;
    setCart({ ...cart, items: { ...cart.items, [item.cartKey || item.p.id]: { ...item, qty: nextQty } } });
  };
  const place = async () => {
    if (lock.current) return;
    if (!session) { needLogin(); return; }
    const name = (profile.name || '').trim(), phone = (profile.phone || '').trim(), address = (profile.address || '').trim();
    const pincode = String(profile.pincode || (loc && loc.pincode) || '').trim();
    if (!name || !/^\d{10}$/.test(phone) || (dtype === 'delivery' && (!address || !/^\d{6}$/.test(pincode)))) {
      setMsg(dtype === 'delivery' ? 'Enter name, 10-digit phone, full address and 6-digit PIN Code' : 'Enter your name and 10-digit phone'); return;
    }
    if (dtype === 'delivery' && (!cart.shop || cart.shop.delivery_enabled === false || !hasValidGps(loc))) {
      setMsg(trs('Please enable your location to continue.') + ' / ' + trs('Pickup'));
      return;
    }
    if (pay === 'upi') {
      const has = !!(pinfo && (pinfo.upi_id || pinfo.qr_url));
      if (!has) { setMsg('This shop has not added UPI details yet. Please choose Cash on Delivery.'); return; }
      if (!isUtr(utr)) { setMsg('Pay first, then enter the 12-digit UTR number to place the order.'); return; }
    }
    if (!canPlace) {
      setMsg(feeState === 'unavailable' ? 'Delivery is not available to this address. Choose Pickup or change the address.'
        : feeState === 'error' ? (feeBad || 'Delivery charge could not be verified. Please retry.')
        : feeState === 'address' ? 'Enter your full delivery address' : 'Checking the delivery charge. Please wait a moment.');
      return;
    }
    if (dtype === 'delivery' && syncProfile) syncProfile();
    lock.current = true; setBusy(true); setMsg('');
    let kBefore = 0;
    let orderLoc = loc;
    try {
      if (dtype === 'delivery') {
        orderLoc = await detectArea();
        const freshFee = deliveryFeeForLocation(cart.shop, deliveryFees, address + '\nPIN Code: ' + pincode, orderLoc);
        if (!Number.isFinite(freshFee)) throw new Error('Fresh GPS se delivery charge calculate nahi ho paaya.');
        if (Math.abs(freshFee - deliveryFee) > 0.005) {
          if (onLocFresh) onLocFresh(orderLoc);
          setMsg('Fresh GPS ke hisaab se delivery charge ' + money(freshFee) + ' hai. Dobara Place order dabayein.');
          lock.current = false; setBusy(false); return;
        }
      }
      // 0) Khata: re-check approval + shop specific limit with fresh numbers right before ordering
      if (pay === 'khata') {
        const acc = await loadKhata();
        if (!acc) { setMsg('Khata is not available for this shop (not approved, blocked or invalid). Please choose another payment method.'); setPay('cod'); lock.current = false; setBusy(false); return; }
        const lim = Number(acc.credit_limit || 0), used = Number(acc.balance || 0), av = Math.max(0, lim - used);
        setKacc(acc);
        if (orderTotal > av + 0.005) {
          setMsg('Not enough Khata credit. Available ' + money(av) + ' (limit ' + money(lim) + ', due ' + money(used) + '), order total ' + money(orderTotal) + '. Pay your due, ask the shop to increase the limit, or choose another payment method.');
          lock.current = false; setBusy(false); return;
        }
        kBefore = used;
      }
      // 1) re-check stock right before ordering
      const ids = [...new Set(items.map((i) => i.p.id))].join(',');
      const fresh = await api('/rest/v1/products?id=in.(' + ids + ')&select=id,name,online_qty,active,unit');
      const variantIds = items.filter(i => i.p.variant_id).map(i => i.p.variant_id);
      const freshVariants = variantIds.length ? await api('/rest/v1/product_variants?id=in.(' + variantIds.join(',') + ')&select=id,online_qty,active,unit,variant_label') : [];
      const bad = [];
      items.forEach((i) => {
        if (i.p.variant_id) {
          const parent = (fresh || []).find(x => String(x.id) === String(i.p.id));
          const f = (freshVariants || []).find(x => String(x.id) === String(i.p.variant_id));
          if (!parent || parent.active === false || !f || f.active === false) bad.push(i.p.name + ' (' + (i.p.variant_label || 'variant') + ' unavailable)');
          else if (Number(f.online_qty) + 1e-9 < i.qty) bad.push(i.p.name + ' (' + (i.p.variant_label || 'variant') + ': only ' + qtyLabel(Number(f.online_qty), f.unit || i.p.unit) + ' left)');
        } else {
          const f = (fresh || []).find((x) => x.id === i.p.id);
          if (!f || f.active === false) bad.push(i.p.name + ' (not available)');
          else if (Number(f.online_qty) + 1e-9 < i.qty) bad.push(i.p.name + ' (only ' + qtyLabel(Number(f.online_qty), f.unit) + ' left)');
        }
      });
      if (bad.length) { setMsg('Not enough stock: ' + bad.join(', ') + '. Please update your cart.'); lock.current = false; setBusy(false); return; }
      // 2) place the order through the RPC
      const orderArgs = {
        p_shop_id: cart.shop.id,
        p_items: items.map((i) => ({ product_id: i.p.id, ...(i.p.variant_id ? { variant_id: i.p.variant_id } : {}), qty: i.qty })),
        p_customer_name: name,
        p_customer_phone: phone,
        p_customer_address: dtype === 'pickup' && !address ? 'Pickup from shop' : (dtype === 'delivery' ? address + '\nPIN Code: ' + pincode + (orderLoc && orderLoc.plus_code ? '\nPlus Code: ' + orderLoc.plus_code : '') : address),
        p_delivery_type: dtype,
        p_buyer_latitude: hasValidGps(orderLoc) ? Number(orderLoc.lat) : null,
        p_buyer_longitude: hasValidGps(orderLoc) ? Number(orderLoc.lng) : null,
      };
      let res;
      if (pay === 'khata') {
        // Khata goes ONLY through the secure function: it locks the account and checks status + credit on the server
        try {
          res = await rpc('place_order_khata_with_location', orderArgs);
        } catch (ek) {
          if (isMissingFn(ek)) throw new Error('Secure Khata ordering is not set up yet. Please choose another payment method.');
          throw ek;
        }
      } else {
        res = await rpc('place_order_with_location', { ...orderArgs, p_payment_method: pay });
      }
      let r = res;
      if (Array.isArray(r)) r = r[0];
      if (r && typeof r === 'object' && (r.success === false || r.ok === false || r.error)) {
        throw new Error(typeof r.error === 'string' ? r.error : (r.message || 'Order could not be placed'));
      }
      const id = r && typeof r === 'object' ? (r.order_id || r.id || (r.order && r.order.id)) : r;
      if (!id) throw new Error('Order response was not understood. Please check My Orders before trying again.');
      const number = r && typeof r === 'object' ? (r.order_number || (r.order && r.order.order_number)) : null;
      // the SERVER is the authority: use its final amount / fee when the response carries them
      const srvTotal = r && typeof r === 'object' ? Number(r.total_amount !== undefined && r.total_amount !== null ? r.total_amount : (r.order && r.order.total_amount)) : NaN;
      // The location-aware Supabase RPC returns the final server-calculated fee.
      const srvFee = Number(r && typeof r === 'object' ? (r.delivery_fee !== undefined && r.delivery_fee !== null ? r.delivery_fee : (r.order && r.order.delivery_fee)) : NaN);
      const paid = Number.isFinite(srvTotal) && srvTotal > 0 ? srvTotal : orderTotal;
      const paidFee = Number.isFinite(srvFee) && srvFee >= 0 ? srvFee : deliveryFee;
      const amtMsg = Math.abs(paid - orderTotal) > 0.01
        ? 'The final amount confirmed by the system is ' + money(paid) + ' (you were shown ' + money(orderTotal) + '). Please tell the shop if you paid a different amount.' : '';
      // 3) UPI: save the UTR number with the order
      let utrMsg = '';
      if (pay === 'upi') {
        try {
          await rpc('submit_order_utr', { p_order: String(id), p_utr: utr.trim() });
        } catch (e2) {
          if (e2 && (e2.code === '23505' || /duplicate|unique/i.test(String(e2.message || '')))) {
            utrMsg = 'This UTR number was already used for another order. Please contact the shop.';
          } else {
            utrMsg = 'UTR could not be saved (' + errMsg(e2) + '). Please tell the shop your UTR number: ' + utr.trim();
          }
        }
      }
      let khataMsg = '';
      if (pay === 'khata') {
        try {
          const a2 = await loadKhata();
          if (a2 && Number(a2.balance || 0) + 0.01 < kBefore + paid) {
            khataMsg = 'Order placed, but your Khata due did not update automatically. Please tell the shop before delivery.';
          }
        } catch (e3) { /* the order itself is placed; the due can be checked in My Khata */ }
      }
      if (syncProfile) syncProfile();
      onDone({ id: String(id), number, shop: cart.shop, items, total: paid, subtotal: total, deliveryFee: dtype === 'pickup' ? 0 : paidFee,
        deliveryArea: dtype === 'delivery' ? (r && r.delivery_area ? r.delivery_area : '') : '',
        deliverySlot: dtype === 'delivery' ? (r && r.delivery_slot ? r.delivery_slot : deliverySlot) : '',
        pay, pickup: dtype === 'pickup', utr: pay === 'upi' ? utr.trim() : '', utrMsg, khataMsg, amtMsg });
    } catch (e) { setMsg(orderErrMsg(e)); lock.current = false; }
    setBusy(false);
  };
  return (
    <View style={{ flex: 1, backgroundColor: BG }}>
    <ScrollView keyboardShouldPersistTaps="handled" style={{ backgroundColor: BG }} contentContainerStyle={{ paddingBottom: 142 }}>
      <Head title="Cart" sub={cart.shop.name} color={GREEN} />
      {shopGroups.length > 1 && <View style={{ marginHorizontal: 14, marginTop: 12, padding: 12, borderRadius: 15, backgroundColor: '#102b4d', borderWidth: 1, borderColor: '#29496d' }}>
        <RNText style={{ color: '#c5d8ee', fontSize: 12, fontWeight: '800', marginBottom: 8 }}>SAVED SHOP CARTS · ORDER ONE SHOP AT A TIME</RNText>
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          {shopGroups.map((g) => {
            const count = Object.keys(g.items || {}).length;
            const active = g.shop.id === cart.shop.id;
            return <TouchableOpacity key={g.shop.id} onPress={() => onSelectShop && onSelectShop(g.shop.id)} activeOpacity={0.85}
              style={{ paddingHorizontal: 13, paddingVertical: 9, borderRadius: 12, marginRight: 8, backgroundColor: active ? '#20c5d8' : '#0a203e', borderWidth: 1, borderColor: active ? '#20c5d8' : '#355675' }}>
              <RNText style={{ color: active ? '#06213d' : '#f4f8ff', fontWeight: '800', fontSize: 12 }}>{g.shop.name}</RNText>
              <RNText style={{ color: active ? '#06213d' : '#b9cbe0', fontSize: 10 }}>{count} {count === 1 ? 'item' : 'items'}</RNText>
            </TouchableOpacity>;
          })}
        </ScrollView>
      </View>}
      <View style={{ marginHorizontal: 14, marginTop: 14 }}>
        {items.map((i) => {
          const original = Number(i.p.original_price || 0);
          const pct = productDiscountPercent(i.p);
          const discounted = isProductDealLive(i.p);
          return (
            <View key={i.cartKey || i.p.id} style={{ flexDirection: 'row', alignItems: 'center', backgroundColor: '#102b4d', borderWidth: 1, borderColor: '#29496d', borderRadius: 19, padding: 11, marginBottom: 12, shadowColor: '#000', shadowOpacity: 0.16, shadowRadius: 9, shadowOffset: { width: 0, height: 4 }, elevation: 3 }}>
              <Photo url={i.p.image_url} name={i.p.name} size={82} />
              <View style={{ flex: 1, marginLeft: 12, minWidth: 0 }}>
                <RNText style={{ color: '#f4f8ff', fontSize: 15, fontWeight: '800' }} numberOfLines={2}>{i.p.name}</RNText>
                <RNText style={{ color: '#b9cbe0', fontSize: 11, marginTop: 2 }}>{unitLabel(i.p.unit)}{i.p.variant_label ? ' · ' + i.p.variant_label : ''}</RNText>
                <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6, marginTop: 5 }}>
                  <RNText style={{ color: '#fff', fontSize: 15, fontWeight: '900' }}>{money(i.p.price)}</RNText>
                  {discounted && <View style={{ backgroundColor: '#d8f6e7', borderRadius: 10, paddingHorizontal: 7, paddingVertical: 3 }}>
                    <RNText style={{ color: '#176b45', fontSize: 10, fontWeight: '900' }}>{pct}% OFF</RNText>
                  </View>}
                  {original > Number(i.p.price) && <RNText style={{ color: '#9aadc4', fontSize: 11, textDecorationLine: 'line-through' }}>{money(original)}</RNText>}
                </View>
                <RNText style={{ color: '#c5d8ee', fontSize: 11, marginTop: 4 }}>{money(i.p.price)} × {qtyLabel(i.qty, i.p.unit)} = {money(i.p.price * i.qty)}</RNText>
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 8 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 9, backgroundColor: '#0a203e', borderWidth: 1, borderColor: '#355675', borderRadius: 20, paddingHorizontal: 5, paddingVertical: 3 }}>
                    <TouchableOpacity onPress={() => changeQty(i, -1)} activeOpacity={0.75} style={{ width: 27, height: 27, borderRadius: 14, backgroundColor: '#1b4568', alignItems: 'center', justifyContent: 'center' }}>
                      <RNText style={{ color: '#fff', fontWeight: '900', fontSize: 17 }}>−</RNText>
                    </TouchableOpacity>
                    <RNText style={{ color: '#fff', fontWeight: '900', minWidth: 15, textAlign: 'center' }}>{i.qty}</RNText>
                    <TouchableOpacity onPress={() => changeQty(i, 1)} activeOpacity={0.75} disabled={Number(i.p.online_qty) > 0 && Number(i.qty) >= Number(i.p.online_qty)} style={{ width: 27, height: 27, borderRadius: 14, backgroundColor: '#20c5d8', alignItems: 'center', justifyContent: 'center', opacity: Number(i.p.online_qty) > 0 && Number(i.qty) >= Number(i.p.online_qty) ? 0.45 : 1 }}>
                      <RNText style={{ color: '#06213d', fontWeight: '900', fontSize: 17 }}>+</RNText>
                    </TouchableOpacity>
                  </View>
                  <TouchableOpacity onPress={() => remove(i.cartKey || i.p.id)} activeOpacity={0.7} style={{ paddingHorizontal: 9, paddingVertical: 6 }}>
                    <RNText style={{ color: '#ff8292', fontSize: 11, fontWeight: '800' }}>Remove</RNText>
                  </TouchableOpacity>
                </View>
              </View>
            </View>
          );
        })}
      </View>
      <View style={s.card}>
        <View style={[s.rowB, { marginTop: 10 }]}>
          <Text style={s.sub}>Subtotal</Text>
          <RNText style={{ color: INK, fontWeight: '700' }}>{money(total)}</RNText>
        </View>
        <View style={[s.rowB, { marginTop: 4 }]}>
          <RNText style={[s.sub, { flex: 1 }]}>{feeNote ? 'Delivery charge (' + feeNote + ')' : 'Delivery charge'}</RNText>
          <RNText style={{ color: INK, fontWeight: '700' }}>
            {feeState === 'pickup' ? money(0) + ' (Pickup)'
              : feeState === 'loading' ? 'Checking...'
              : feeState === 'address' ? 'Enter address'
              : feeState === 'unavailable' ? 'Not available' : feeState === 'error' && !hasValidGps(loc) ? 'Location select karein' : feeState === 'error' ? 'Please retry'
              : feeUnknown ? 'Set by shop' : money(deliveryFee)}
          </RNText>
        </View>
        <View style={[s.rowB, { marginTop: 8 }]}>
          <Text style={[s.h, { fontSize: 23 }]}>Total payable</Text>
          <Text style={[s.h, { fontSize: 23 }]}>{money(orderTotal)}</Text>
        </View>
        {dtype === 'delivery' && !!deliverySlot && <View style={{ marginTop: 8 }}><TouchableOpacity onPress={() => setShowFeeInfo((v) => !v)} activeOpacity={0.75} style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 6 }}><Ionicons name="information-circle-outline" size={17} color={BLUE} /><Text style={{ color: BLUE, fontWeight: '700', marginLeft: 6 }}>{trs('Charges kaise lagte hain')}</Text><Ionicons name={showFeeInfo ? 'chevron-up' : 'chevron-down'} size={16} color={BLUE} style={{ marginLeft: 4 }} /></TouchableOpacity>{showFeeInfo && <Text style={s.sub}>{trs('Seller ke configured area/time charges apply honge. 5 km ke baad har extra km par ₹10. Distance GPS coordinates se calculate hota hai.')}</Text>}</View>}
        {feeUnknown && <Text style={[s.sub, { marginTop: 6 }]}>Any delivery charge of this shop is added when the order is placed. The final amount is confirmed on the order.</Text>}
        {feeState === 'loading' && <SkeletonRows count={1} compact />}
        {feeState === 'address' && <Text style={[s.sub, { marginTop: 6 }]}>This shop charges delivery by area. Enter your full address below to see the delivery charge.</Text>}
        {feeState === 'unavailable' && (
          <View style={{ marginTop: 8 }}>
            <Msg t={'Delivery is not available to your address.' + (areaList ? ' This shop delivers to: ' + areaList + '.' : '') + ' Change the address or choose Pickup.'} />
          </View>
        )}
        {feeState === 'error' && (
          <View style={{ marginTop: 8 }}>
            <Msg t={feeBad || 'Delivery charge could not be verified.'} />
            {!hasValidGps(loc) && dtype === 'delivery' && <Btn kind="o" t={trs('Use current location')} onPress={onOpenLocation} style={{ marginTop: 8, minHeight: 48 }} />}
            {!!feesError && <Btn small kind="o" t="Retry" onPress={() => setFeesTick((n) => n + 1)} />}
          </View>
        )}
      </View>
      <View style={s.card}>
        <Text style={s.h}>Delivery type</Text>
        <View style={{ flexDirection: 'row' }}>
          <Chip t="Home Delivery" on={dtype === 'delivery'} onPress={() => setDtype('delivery')} />
          <Chip t="Pickup" on={dtype === 'pickup'} onPress={() => setDtype('pickup')} />
        </View>
      </View>
      <View style={s.card}>
        <Text style={s.h}>Delivery details</Text>
        <Field label="Your name" value={profile.name} onChangeText={(v) => setProfile({ ...profile,
          name: v })} autoCapitalize="words" />
        <Field label="Phone (10 digits)" value={profile.phone} onChangeText={(v) => setProfile({ ...profile, phone: v })} keyboardType="number-pad" maxLength={10} />
        <Field label={dtype === 'delivery' ? 'Full address' : 'Full address (optional for pickup)'} value={profile.address} onChangeText={(v) => setProfile({ ...profile,
          address: v })} multiline autoCapitalize="sentences" />
        {dtype === 'delivery' && <Field label="PIN Code (6 digits)" value={profile.pincode || (loc && loc.pincode) || ''} onChangeText={(v) => setProfile({ ...profile, pincode: v.replace(/\D/g, '').slice(0, 6) })} keyboardType="number-pad" maxLength={6} /> }
        <Text style={s.label}>Payment</Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
          <Chip t="Cash on Delivery" on={pay === 'cod'} onPress={() => setPay('cod')} />
          <Chip t="UPI" on={pay === 'upi'} onPress={() => setPay('upi')} />
          {!!kacc && <Chip t="Khata (Udhaar)" color={AMBER} on={pay === 'khata'} disabled={!kOk || kLoading}
            onPress={() => { setPay('khata'); refreshKhata(); }} />}
        </View>
        {!!kacc && !kOk && pay !== 'khata' && (
          <RNText style={[s.sub, { marginTop: 6 }]}>{'Khata is unavailable for this order: available credit ' + money(kAvail) + ', order total ' + money(orderTotal) + '.'}</RNText>
        )}
        {pay === 'khata' && !!kacc && (
          <View style={{ marginTop: 10, padding: 12, borderRadius: 12, backgroundColor: SURFACE, borderWidth: 1, borderColor: LINE }}>
            <View style={s.rowB}><Text style={s.sub}>Credit limit</Text><RNText style={{ color: INK, fontWeight: '700' }}>{money(kLimit)}</RNText></View>
            <View style={[s.rowB, { marginTop: 4 }]}><Text style={s.sub}>Used credit (due)</Text><RNText style={{ color: kUsed > 0 ? RED : GREEN, fontWeight: '700' }}>{money(kUsed)}</RNText></View>
            <View style={[s.rowB, { marginTop: 4 }]}><Text style={s.sub}>Available credit</Text><RNText style={{ color: kOk ? GREEN : RED, fontWeight: '800' }}>{money(kAvail)}</RNText></View>
            {kOk
              ? <Text style={[s.sub, { marginTop: 8 }]}>{'This order (' + money(orderTotal) + ') will be added to your Khata due at ' + cart.shop.name + '.'}</Text>
              : <Msg t={'Not enough Khata credit for this order (' + money(orderTotal) + '). Available: ' + money(kAvail) + '. Choose another payment method or ask the shop to increase your limit.'} />}
          </View>
        )}
        {pay === 'upi' && <Text
          style={[s.sub, { marginTop: 2 }]}>UPI payment is confirmed only after the shop verifies it.</Text>}
        {pay === 'upi' && (
          <UpiPayBox shop={cart.shop} total={orderTotal} info={pinfo} loading={ploading} err={perr}
            utr={utr} setUtr={setUtr} />
        )}
      </View>
      <View style={{ height: 24 }} />
    </ScrollView>
    <View style={{ position: 'absolute', left: 14, right: 14, bottom: 10, backgroundColor: '#0b203b', borderWidth: 1, borderColor: LINE, borderRadius: 18, padding: 10, elevation: 12 }}>
      <Msg t={msg} />
      <Btn kind="g" t={busy ? 'Please wait...' : feeState === 'loading' ? 'Checking delivery charge...' : !canPlace ? 'Delivery not available' : pay === 'khata' && kLoading ? 'Checking Khata credit...' : pay === 'khata' && !kOk ? 'Khata credit not enough' : 'Place order • ' + money(orderTotal)} onPress={place} disabled={busy || !canPlace || (pay === 'khata' && (kLoading || !kOk))} style={{ minHeight: 54 }} />
      {!session && <Text style={[s.sub, { textAlign: 'center', marginTop: 6 }]}>Login or sign up to continue</Text>}
    </View>
    </View>
  );
}

function Success({ done, onTrack, onHome }) {
  return (
    <ScrollView contentContainerStyle={{ alignItems: 'center', padding: 24, paddingTop: 70 }} style={{ backgroundColor: BG }}>
      <View style={s.okOuter}>
        <View style={s.okInner}>
          <RNText style={{ color: '#fff', fontSize: 44, fontWeight: '800' }}>✓</RNText>
        </View>
      </View>
      <Text
        style={{ fontSize: 28, fontWeight: '800', color: INK, textAlign: 'center',
          marginTop: 22 }}>Order placed{'\n'}successfully!</Text>
      <RNText
        style={[s.sub, { textAlign: 'center', marginTop: 8, fontSize: 14 }]}>{done.shop.name} {trs('will confirm within 10 minutes')}</RNText>
      <View style={[s.card, { alignSelf: 'stretch', marginTop: 24, marginHorizontal: 0 }]}>
        <View style={s.rowB}><Text style={s.shopN}>{done.number ? '#' + done.number : shortId(done.id)}</Text><Tag t="New" kind="b" /></View>
        <RNText style={[s.sub, { marginTop: 4 }]} selectable>ID: {done.id}</RNText>
        <RNText
          style={[s.sub, { marginVertical: 8 }]}>{done.items.map((i) => i.p.name + ' ' + qtyLabel(i.qty, i.p.unit)).join(', ')}</RNText>
        {done.subtotal !== undefined && (
          <View style={{ marginBottom: 6 }}>
            <View style={s.rowB}><Text style={s.sub}>Subtotal</Text><RNText style={{ color: INK, fontWeight: '700' }}>{money(done.subtotal)}</RNText></View>
            {!!done.deliveryArea && <View style={s.rowB}><Text style={s.sub}>Delivery area</Text><RNText style={{ color: INK, fontWeight: '700' }}>{done.deliveryArea}</RNText></View>}
            {!!done.deliverySlot && <View style={s.rowB}><Text style={s.sub}>Order-time slot (IST)</Text><RNText style={{ color: INK, fontWeight: '700' }}>{done.deliverySlot}</RNText></View>}
            <View style={[s.rowB, { marginTop: 2 }]}><Text style={s.sub}>Delivery charge</Text><RNText style={{ color: INK, fontWeight: '700' }}>{money(done.deliveryFee || 0)}</RNText></View>
          </View>
        )}
        <View style={s.rowB}>
          <Text style={s.sub}>{(done.pickup ? 'Pickup' : 'Home Delivery') + ' • ' + (done.pay === 'upi' ? 'UPI' : done.pay === 'khata' ? 'Khata (Udhaar)' : 'Cash on Delivery')}</Text>
          <Text style={s.price}>{money(done.total)}</Text>
        </View>
        {done.pay === 'upi' && !!done.utr && (
          <View style={[s.rowB, { marginTop: 8 }]}>
            <Text style={s.sub}>UTR Number</Text>
            <RNText selectable style={{ color: INK, fontWeight: '800' }}>{done.utr}</RNText>
          </View>
        )}
        {done.pay === 'upi' && <Text
          style={[s.sub, { marginTop: 6 }]}>UPI payment is confirmed only after the shop verifies it.</Text>}
        {!!done.utrMsg && <View style={{ marginTop: 6 }}><Msg t={done.utrMsg} /></View>}
        {done.pay === 'khata' && <Text
          style={[s.sub, { marginTop: 6 }]}>{'This amount is added to your Khata due at ' + done.shop.name + '.'}</Text>}
        {!!done.khataMsg && <View style={{ marginTop: 6 }}><Msg t={done.khataMsg} /></View>}
        {!!done.amtMsg && <View style={{ marginTop: 6 }}><Msg t={done.amtMsg} /></View>}
      </View>
      <View style={{ alignSelf: 'stretch', gap: 10, marginTop: 14 }}>
        <Btn t="View my orders" onPress={onTrack} />
        <Btn kind="o" t="Go to Home" onPress={onHome} />
      </View>
    </ScrollView>
  );
}
// ======================================================================
// BUYER: FEEDBACK SHEET (rate a delivered order)
// ======================================================================
function ReviewSheet({ o, onClose, onDone }) {
  const [rating, setRating] = useState(5);
  const [txt, setTxt] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const LBL = ['', 'Very bad', 'Bad', 'Okay', 'Good', 'Excellent'];
  const submit = async () => {
    if (busy) return;
    setBusy(true); setMsg('');
    try {
      await newRpc('submit_review', { p_order: o.id, p_rating: rating, p_comment: txt.trim() || null });
      onDone({ order_id: o.id, rating, comment: txt.trim() });
    } catch (e) {
      if (e && (e.code === '23505' || /duplicate/i.test(String(e.message || '')))) setMsg('You already reviewed this order.');
      else setMsg(errMsg(e));
    }
    setBusy(false);
  };
  return (
    <Sheet onClose={onClose}>
      <View style={s.rowB}>
        <Text style={s.h}>Rate your order</Text>
        <TouchableOpacity onPress={onClose}><Text style={{ color: MUTE }}>Close</Text></TouchableOpacity>
      </View>
      <RNText style={s.sub}>{(o.shops ? o.shops.name : '') + ' · ' + orderNo(o)}</RNText>
      <View style={{ alignItems: 'center', marginVertical: 16 }}>
        <Stars v={rating} onChange={setRating} size={42} />
        <RNText style={{ color: GOLD, fontWeight: '800', marginTop: 6, fontSize: 16 }}>{LBL[rating]}</RNText>
      </View>
      <Field label="Your feedback (optional)" value={txt} onChangeText={setTxt} multiline autoCapitalize="sentences"
        placeholder="Product quality, delivery, shop behaviour..." />
      <Msg t={msg} />
      <View style={{ height: 8 }} />
      <Btn kind="g" t={busy ? 'Please wait...' : 'Submit feedback'} onPress={submit} disabled={busy} style={{ minHeight: 50 }} />
    </Sheet>
  );
}

// ======================================================================
// BUYER: ORDERS + TRACK ORDER  (get_my_orders_paginated RPC)
// ======================================================================

function BuyerDeliveryPartnerInfo({ order }) {
  const [info, setInfo] = useState(null);
  const [err, setErr] = useState('');
  const [ratingBusy, setRatingBusy] = useState(false);
  const [ratingMsg, setRatingMsg] = useState('');
  const rateRider = async (rating) => {
    setRatingBusy(true); setRatingMsg('');
    try {
      await rpc('buyer_rate_delivery_partner', { p_order_id: order.id, p_rating: rating, p_review: null });
      setRatingMsg('Thanks for rating your delivery partner.');
      const fresh = await rpc('buyer_get_order_delivery_info', { p_order_id: order.id });
      setInfo(Array.isArray(fresh) ? fresh[0] : fresh);
    } catch (e) { setRatingMsg(errMsg(e)); }
    finally { setRatingBusy(false); }
  };
  const load = async () => {
    try {
      const r = await rpc('buyer_get_order_delivery_info', { p_order_id: order.id });
      setInfo(Array.isArray(r) ? r[0] : r);
      setErr('');
    } catch (e) { setErr(errMsg(e)); }
  };
  useEffect(() => {
    let dead = false;
    const run = async () => { try {
      const r = await rpc('buyer_get_order_delivery_info', { p_order_id: order.id });
      if (!dead) { setInfo(Array.isArray(r) ? r[0] : r); setErr(''); }
    } catch (e) { if (!dead) setErr(errMsg(e)); } };
    run();
    const timer = setInterval(run, 12000);
    return () => { dead = true; clearInterval(timer); };
  }, [order.id]);
  if (!info) return <View style={s.card}><Text style={s.h}>🛵 Delivery Partner</Text><Text style={s.sub}>Loading delivery details...</Text>{!!err && <Msg t={err} />}</View>;
  if (!info.assigned) return (
    <View style={s.card}>
      <Text style={s.h}>🛵 Delivery Partner</Text>
      <Text style={s.sub}>Your seller is arranging the delivery partner. Your 6-digit order confirmation code appears as soon as the seller approves your order.</Text>
      {!!info.delivery_otp && info.delivery_verified !== true && <View style={{ marginTop: 12, padding: 14, borderRadius: 12, backgroundColor: 'rgba(32,197,223,0.12)', borderWidth: 1, borderColor: LINE, alignItems: 'center' }}>
        <Text style={s.sub}>Show this code to the delivery partner only after receiving your parcel</Text>
        <Text selectable style={{ color: BLUE, fontSize: 28, fontWeight: '900', letterSpacing: 5, marginTop: 4 }}>{info.delivery_otp}</Text>
        <Text style={s.sub}>Valid until {info.otp_expires_at ? new Date(info.otp_expires_at).toLocaleString() : 'expiry'}</Text>
      </View>}
      {!!info.delivery_verified && <Tag t="Delivery verified" kind="g" />}
      {!!err && <Msg t={err} />}
    </View>
  );
  const rider = info.rider || {};
  return (
    <View style={s.card}>
      <View style={s.rowB}>
        <Text style={s.h}>🛵 Your Delivery Partner</Text>
        <Tag t="Shop verified" kind="g" />
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 8, gap: 12 }}>
        <View style={[s.mic, { backgroundColor: '#e4f7ef' }]}><RNText style={{ fontSize: 25 }}>🛵</RNText></View>
        <View style={{ flex: 1 }}>
          <RNText style={s.shopN}>{rider.name || 'NearKart Rider'}</RNText>
          <RNText style={s.sub}>{rider.rider_code || ''} · {rider.shop_name || ''}</RNText>
          <RNText style={s.sub}>{rider.total_deliveries || 0} completed deliveries · {Number(rider.rating_count || 0) > 0 ? '★ ' + Number(rider.rating || 0).toFixed(1) + ' rating' : 'No ratings yet'}</RNText>
        </View>
      </View>
      {!!info.delivery_otp && info.delivery_verified !== true && (
        <View style={{ marginTop: 14, padding: 14, borderRadius: 12, backgroundColor: 'rgba(32,197,223,0.12)', borderWidth: 1, borderColor: LINE, alignItems: 'center' }}>
          <Text style={s.sub}>Share this OTP only after receiving your parcel</Text>
          <Text selectable style={{ color: BLUE, fontSize: 28, fontWeight: '900', letterSpacing: 5, marginTop: 4 }}>{info.delivery_otp}</Text>
          <Text style={s.sub}>Valid until {info.otp_expires_at ? new Date(info.otp_expires_at).toLocaleString() : 'expiry'}</Text>
        </View>
      )}
      {info.delivery_verified && <Tag t="Delivery verified" kind="g" />}
      {order.status === 'delivered' && (
        <View style={{ marginTop: 12, borderTopWidth: 1, borderTopColor: LINE, paddingTop: 12 }}>
          <Text style={s.shopN}>Rate your delivery partner</Text>
          {info.my_rating ? <Text style={[s.sub, { marginTop: 5 }]}>Your rating: {'★'.repeat(Number(info.my_rating))} ({info.my_rating}/5)</Text> : (
            <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
              {[1,2,3,4,5].map(n => <TouchableOpacity key={n} disabled={ratingBusy} onPress={() => rateRider(n)}
                style={{ backgroundColor: 'rgba(255,209,102,0.14)', borderWidth: 1, borderColor: GOLD, borderRadius: 10, paddingVertical: 10, paddingHorizontal: 13 }}>
                <Text style={{ color: '#9a6700', fontWeight: '900' }}>{n} ★</Text>
              </TouchableOpacity>)}
            </View>
          )}
          {!!ratingMsg && <Text style={s.sub}>{ratingMsg}</Text>}
        </View>
      )}
      {!!err && <Msg t={err} />}
    </View>
  );
}

function TrackOrder({ o, onBack, onReorder, review, onRate }) {
  const [more, setMore] = useState(false);
  const [pinfo] = useOrderPay(o);
  const items = o.order_items || [];
  const cancelled = o.status === 'cancelled';
  const FLOW = flowOf(o);
  const idx = FLOW.indexOf(o.status);
  const sub = items.reduce((t, i) => t + Number(i.price) * Number(i.qty), 0);
  const shopName = o.shops ? o.shops.name : '';
  const shopPhone = o.shops ? o.shops.phone : '';
  const po = o.pay === 'upi' && pinfo.status ? { ...o, payment_status: pinfo.status } : o;
  return (
    <ScrollView style={{ backgroundColor: BG }}>
      <View style={[s.head, { paddingBottom: 20, backgroundColor: AMBER }]}>
        <View style={s.rowB}>
          <TouchableOpacity onPress={onBack}>
            <RNText style={{ color: '#fff', fontSize: 24 }}>←</RNText>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => callPhone(shopPhone)}>
            <Text style={{ color: '#fff', fontWeight: '700' }}>Help ⓘ</Text>
          </TouchableOpacity>
        </View>
        <Text style={s.headT}>My Order</Text>
        <RNText
          style={{ color: '#fff3d9', marginTop: 2 }}>{orderNo(o)}{shopName ? ' · ' + shopName : ''}</RNText>
      </View>

      {!cancelled && (
        <View style={[s.card, s.rowB, { backgroundColor: SURFACE, borderColor: LINE }]}>
          <View style={{ flex: 1 }}>
            <Text style={s.sub}>{o.pickup ? 'Pickup' : 'Estimated Delivery'}</Text>
            <Text
              style={{ color: GREEN, fontWeight: '800', fontSize: 15, marginTop: 4 }}>
              {o.status === 'delivered' ? 'Delivered' : o.pickup ? 'Pickup from shop' : estWindow(o.created_at)}
            </Text>
          </View>
          <RNText style={{ fontSize: 44 }}>{o.pickup ? '🏪' : '🛵'}</RNText>
        </View>
      )}

      <View style={s.card}>
        <Text style={s.h}>Order Status</Text>
        {cancelled ? (
          <View>
            <Tag t="Order cancelled" kind="r" />
            {!!o.cancel_reason && <Text style={{ color: RED, marginTop: 8 }}>{o.cancel_reason}</Text>}
          </View>
        ) : FLOW.map((k, i) => {
          const last = i === FLOW.length - 1;
          const done = i < idx || (o.status === 'delivered' && i === idx);
          const current = i === idx && !done;
          const st = STEPS[k];
          return (
            <View key={k} style={{ flexDirection: 'row' }}>
              <View style={{ width: 28, alignItems: 'center' }}>
                <View
                  style={[s.dot, done && { backgroundColor: GREEN, borderColor: GREEN },
                    current && { borderColor: BLUE }]}>
                  {done && <RNText style={{ color: '#fff', fontSize: 12, fontWeight: '800' }}>✓</RNText>}
                </View>
                {!last && <View
                  style={{ width: 2, flex: 1, backgroundColor: i < idx ? GREEN : '#d5dcea' }} />}
              </View>
              <View style={{ flex: 1, paddingLeft: 10, paddingBottom: last ? 0 : 18 }}>
                <Text style={[s.shopN, { fontSize: 15 }]}>{st[0]}</Text>
                {k === 'new' && <RNText style={s.sub}>{when(o.created_at)}</RNText>}
                {k !== 'new' && current && !!o.updated_at && <RNText
                  style={s.sub}>{when(o.updated_at)}</RNText>}
                {k !== 'new' && (current || i > idx) && <Text style={s.sub}>{st[1]}</Text>}
              </View>
            </View>
          );
        })}
      </View>

      {!o.pickup && <BuyerDeliveryPartnerInfo order={o} />}

      <View style={s.card}>
        <Text style={s.h}>Delivery Information</Text>
        <Text style={{ color: GREEN, fontWeight: '700' }}>{o.pickup ? '🏪 Pickup from shop' : '🏠 Home Delivery'}</Text>
        <RNText
          style={{ color: INK, marginTop: 6, lineHeight: 20 }}>{o.customer_name ? o.customer_name + '\n' : ''}{o.address}</RNText>
        {!o.pickup && <TouchableOpacity onPress={() => openMap(o.address)} style={{ marginTop: 8 }}>
          <Text style={s.link}>View on Map</Text>
        </TouchableOpacity>}
      </View>

      <View style={s.card}>
        <View style={s.rowB}>
          <Text style={s.h}>Order Summary</Text>
          <TouchableOpacity onPress={() => setMore(!more)}>
            <Text style={s.link}>View Details</Text>
          </TouchableOpacity>
        </View>
        {more && items.map((i) => (
          <View key={i.id} style={[s.rowB, { marginBottom: 6 }]}>
            <View style={{ flex: 1 }}><RNText style={{ color: INK }}>{i.name} · {qtyLabel(Number(i.qty), i.unit)}</RNText>{!!(i.variant_snapshot && i.variant_snapshot.label) && <RNText style={[s.sub, { color: BLUE }]}>{i.variant_snapshot.label}</RNText>}</View>
            <RNText style={{ color: INK }}>{money(i.price * i.qty)}</RNText>
          </View>
        ))}
        <View style={s.rowB}>
          <Text style={s.sub}>{items.length + ' Items'}</Text>
          <RNText style={s.sub}>{money(sub)}</RNText>
        </View>
        {!o.pickup && !!(o.delivery_area || o.delivery_slot) && (
          <View style={{ marginTop: 6 }}>
            {!!o.delivery_area && <View style={s.rowB}><Text style={s.sub}>Delivery area</Text><RNText style={{color:INK,fontWeight:'700',flex:1,textAlign:'right'}}>{o.delivery_area}</RNText></View>}
            {!!o.delivery_slot && <View style={[s.rowB,{marginTop:4}]}><Text style={s.sub}>Order-time slot (IST)</Text><RNText style={{color:INK,fontWeight:'700'}}>{o.delivery_slot}</RNText></View>}
          </View>
        )}
        <View style={[s.rowB, { marginTop: 6 }]}>
          <Text style={s.sub}>Delivery Charge</Text>
          <RNText style={{ color: INK, fontWeight: '700' }}>
            {money(o.pickup ? 0 : Number(o.delivery_fee !== undefined && o.delivery_fee !== null ? o.delivery_fee : (o.deliveryFee !== undefined && o.deliveryFee !== null ? o.deliveryFee : Math.max(0, Number(o.total || 0) - Number(sub || 0)))))}
          </RNText>
        </View>
        <View style={[s.rowB, { marginTop: 10, paddingTop: 10, borderTopWidth: 1, borderTopColor: LINE }]}>
          <Text style={s.shopN}>Total Amount</Text>
          <RNText style={{ color: GREEN, fontWeight: '800', fontSize: 18 }}>{money(o.total)}</RNText>
        </View>
        <RNText style={[s.sub, { marginTop: 4 }]}>{payText(po)}</RNText>
        {o.pay === 'upi' && !!pinfo.utr && (
          <View style={[s.rowB, { marginTop: 6 }]}>
            <Text style={s.sub}>UTR Number</Text>
            <RNText selectable style={{ color: INK, fontWeight: '800' }}>{pinfo.utr}</RNText>
          </View>
        )}
        {o.pay === 'upi' && isPaid(pinfo.status) && (
          <View style={{ marginTop: 8 }}><Tag t="✔ Payment verified" kind="g" /></View>
        )}
        <View style={{ paddingTop: 10, gap: 8 }}>
          <Btn kind="o" t="📄 Print / Save Bill PDF" onPress={() => printOrderInvoice(o, shopName)} />
          <Btn kind="o" t="↗ Share Bill PDF" onPress={() => shareOrderInvoice(o, shopName)} />
        </View>
      </View>

      {o.status === 'delivered' && (
        <View style={[s.card, { backgroundColor: SURFACE, borderColor: LINE }]}>
          <Text style={s.h}>Rate your order</Text>
          {review ? (
            <View>
              <Stars v={Number(review.rating)} size={26} />
              {!!review.comment && <RNText style={{ color: INK, marginTop: 6 }}>{review.comment}</RNText>}
            </View>
          ) : (
            <View>
              <Text style={s.sub}>How was your experience with this shop?</Text>
              <Btn t="Submit feedback" onPress={onRate} style={{ marginTop: 10, backgroundColor: GOLD }} />
            </View>
          )}
        </View>
      )}

      <View style={[s.card, { flexDirection: 'row', alignItems: 'center', gap: 12 }]}>
        <View style={[s.mic, { backgroundColor: '#dcf5e9' }]}>
          <RNText style={{ fontSize: 22 }}>🎧</RNText>
        </View>
        <View style={{ flex: 1 }}>
          <Text style={s.shopN}>Need Help?</Text>
          <Text style={s.sub}>Chat with us or call the store</Text>
        </View>
        {!!shopPhone && <Btn small kind="o" t="Call" onPress={() => callPhone(shopPhone)} />}
      </View>

      <View style={{ padding: 14 }}>
        <Btn kind="o" t="Reorder" onPress={() => onReorder(o)} style={{ minHeight: 52 }} />
      </View>
      <View style={{ height: 20 }} />
    </ScrollView>
  );
}

function BuyerOrders({ session, needLogin, onReorder }) {
  const [os, setOs] = useState([]);
  const [ld, setLd] = useState(false);
  const [err, setErr] = useState('');
  const [selId, setSelId] = useState(null);
  const [limit, setLimit] = useState(PAGE);
  const [rateO, setRateO] = useState(null);
  const [reviews, , addReview] = useMyReviews(session);
  const limRef = useRef(PAGE);
  limRef.current = limit;
  const load = useCallback((silent) => {
    if (!session) return;
    if (!silent) setLd(true);
    rpc('get_my_orders_paginated', { p_limit: limRef.current, p_offset: 0 })
      .then((r) => { setOs(unwrapList(r).map(normOrder)); setErr(''); })
      .catch((e) => setErr(errMsg(e))).finally(() => setLd(false));
  }, [session]);
  useEffect(() => {
    load();
    const t = setInterval(() => load(true), 15000);
    return () => clearInterval(t);
  }, [load, limit]);
  const cancel = (o) => {
    Alert.alert(trs('Cancel order'), orderNo(o), [
      { text: trs('No'), style: 'cancel' },
      { text: trs('Yes'), onPress: async () => {
        try { await rpc('set_order_status', { p_order: o.id, p_status: 'cancelled',
          p_reason: 'Cancelled by customer' }); load(); }
        catch (e) { setErr(errMsg(e)); }
      } },
    ]);
  };
  const sel = selId ? os.find((x) => x.id === selId) : null;
  const sheet = rateO ? (
    <ReviewSheet o={rateO} onClose={() => setRateO(null)}
      onDone={(rv) => { addReview(rv.order_id, rv); setRateO(null); }} />
  ) : null;
  if (sel) {
    return (
      <View style={{ flex: 1 }}>
        <TrackOrder o={sel} onBack={() => setSelId(null)} onReorder={onReorder}
          review={reviews[sel.id]} onRate={() => setRateO(sel)} />
        {sheet}
      </View>
    );
  }
  return (
    <View style={{ flex: 1 }}>
      <ScrollView style={{ backgroundColor: BG }} refreshControl={<RefreshControl refreshing={ld} onRefresh={() => load()} />}>
        <Head title="My Orders" sub="Track live orders and view past purchases" color={AMBER} />
        {!session && (
          <View style={{ padding: 14 }}>
            <Text style={s.empty}>Login or sign up to continue</Text>
            <Btn t="Login" onPress={needLogin} />
          </View>
        )}
        <Msg t={err} />
        {session && !ld && !err && os.length === 0 && <Text style={s.empty}>No orders yet.</Text>}
        {os.map((o) => {
          const items = o.order_items || [];
          const first = items[0];
          const rv = reviews[o.id];
          const edge = o.status === 'delivered' ? GREEN : o.status === 'cancelled' ? RED : BLUE;
          return (
            <TouchableOpacity key={o.id} style={[s.card, { borderLeftWidth: 5, borderLeftColor: edge }]} onPress={() => setSelId(o.id)} activeOpacity={0.85}>
              <View style={s.rowB}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <Text style={s.shopN}>{orderNo(o)}</Text>
                  <Tag t={STATUS[o.status] || o.status} kind={o.status === 'delivered' ? 'g' : o.status === 'cancelled' ? 'r' : 'b'} />
                </View>
                <RNText style={s.sub}>{when(o.created_at)}</RNText>
              </View>
              <View style={[s.prow, { marginTop: 8 }]}>
                <View style={{ flex: 1 }}>
                  <RNText
                    style={s.shopN}>{first ? first.name + (items.length > 1 ? ' + ' + (items.length - 1) + ' more' : '') : ''}</RNText>
                  <RNText style={s.sub}>{o.shops ? o.shops.name : ''}</RNText>
                </View>
                <Text style={s.price}>{money(o.total)}</Text>
              </View>
              <View style={s.rowB}>
                <Text style={s.sub}>{(o.pickup ? 'Pickup' : 'Home Delivery') + ' • ' + (o.pay === 'upi' ? 'UPI' : o.pay === 'khata' ? 'Khata' : 'Cash on Delivery')}</Text>
                <Text style={s.link}>View Details</Text>
              </View>
              {o.status === 'cancelled' && !!o.cancel_reason && <Text
                style={{ color: RED, marginTop: 4 }}>{o.cancel_reason}</Text>}
              {o.status === 'new' && <Btn small kind="r" t="Cancel order" onPress={() => cancel(o)}
                style={{ marginTop: 10, alignSelf: 'flex-start' }} />}
              {o.status === 'delivered' && (rv
                ? <View style={{ marginTop: 8, flexDirection: 'row', alignItems: 'center', gap: 8 }}><Stars v={Number(rv.rating)} size={16} /><Text style={s.sub}>Your rating</Text></View>
                : <Btn small t="⭐ Rate your order" onPress={() => setRateO(o)} style={{ marginTop: 10, alignSelf: 'flex-start', backgroundColor: GOLD }} />)}
              {o.status === 'delivered' && <Btn small t="↻ Buy Again" onPress={() => onReorder(o)}
                style={{ marginTop: 9, alignSelf: 'flex-start' }} />}
            </TouchableOpacity>
          );
        })}
        {os.length >= limit && (
          <View style={{ padding: 14 }}><Btn kind="o" t="Load more" onPress={() => setLimit(limit + PAGE)} /></View>
        )}
        <View style={{ height: 30 }} />
      </ScrollView>
      {sheet}
    </View>
  );
}

// ======================================================================
// BUYER: NOTIFICATIONS - order updates, feedback request, shop offers, new products
// ======================================================================
function NoteCard({ ic, bg, title, text, time, onPress, right }) {
  return (
    <TouchableOpacity activeOpacity={onPress ? 0.85 : 1} onPress={onPress}
      style={[s.card, { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: '#122b4d', borderColor: LINE }]}>
      <View style={[s.mic, { backgroundColor: 'rgba(32,197,223,0.12)' }]}><Ionicons name={({ '🧾': 'receipt-outline', '✅': 'checkmark-circle-outline', '👨‍🍳': 'restaurant-outline', '🛍️': 'bag-handle-outline', '🛵': 'bicycle-outline', '🎉': 'checkmark-done-circle-outline', '❌': 'close-circle-outline', '📒': 'book-outline', '🔔': 'notifications-outline' })[ic] || 'notifications-outline'} size={22} color={BLUE} /></View>
      <View style={{ flex: 1 }}>
        <RNText style={s.shopN} numberOfLines={2}>{title}</RNText>
        {!!text && <RNText style={s.sub} numberOfLines={2}>{text}</RNText>}
        {!!time && <RNText style={[s.sub, { marginTop: 2, opacity: 0.8 }]}>{time}</RNText>}
      </View>
      {right}
    </TouchableOpacity>
  );
}
function NotificationFeed({ onOpen }) {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    if (!SESSION?.uid) { setRows([]); return; }
    setLoading(true); setError('');
    try {
      const data = await api('/rest/v1/notifications?select=id,type,title,body,data,image_url,is_read,created_at&order=created_at.desc&limit=40');
      setRows(Array.isArray(data) ? data : []);
    } catch (e) { setError(errMsg(e)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const markAll = async () => {
    try { await rpc('mark_all_notifications_read', {}); setRows((old) => old.map((n) => ({ ...n, is_read: true }))); }
    catch (e) { setError(errMsg(e)); }
  };
  const open = async (n) => {
    if (!n.is_read) {
      try {
        await api('/rest/v1/notifications?id=eq.' + encodeURIComponent(n.id), { method: 'PATCH', body: { is_read: true } });
        setRows((old) => old.map((x) => x.id === n.id ? { ...x, is_read: true } : x));
      } catch (e) { /* navigation remains available if marking read fails */ }
    }
    if (onOpen) onOpen(n.data || {}, n);
  };
  const unread = rows.filter((n) => !n.is_read).length;
  return (
    <View style={{ marginTop: 8 }}>
      <View style={[s.rowB, { marginHorizontal: 14, marginTop: 12 }]} >
        <View><RNText style={s.h}>Recent notifications</RNText><RNText style={s.sub}>{unread ? unread + ' unread alerts' : 'You are all caught up'}</RNText></View>
        <TouchableOpacity onPress={markAll} disabled={!unread} style={{ padding: 9, opacity: unread ? 1 : 0.45 }}><RNText style={{ color: BLUE, fontWeight: '800', fontSize: 12 }}>Mark all read</RNText></TouchableOpacity>
      </View>
      {loading && rows.length === 0 && <SkeletonRows count={2} compact />}
      {!!error && <RNText style={[s.sub, { marginHorizontal: 14, marginTop: 8 }]}>{error}</RNText>}
      {!loading && rows.length === 0 && !error && <RNText style={[s.sub, { marginHorizontal: 14, marginTop: 8 }]}>No alerts yet. New order and shop updates will appear here.</RNText>}
      {rows.map((n) => (
        <TouchableOpacity key={n.id} onPress={() => open(n)} activeOpacity={0.86}
          style={[s.card, { flexDirection: 'row', alignItems: 'center', gap: 11, borderColor: n.is_read ? LINE : BLUE, backgroundColor: n.is_read ? SURFACE : '#12365d' }]} >
          <View style={[s.mic, { backgroundColor: 'rgba(32,197,223,0.14)' }]}><Ionicons name={n.type === 'new_order' ? 'bag-handle-outline' : n.type === 'offer' || n.type === 'nearby_shop' ? 'pricetag-outline' : 'notifications-outline'} size={22} color={BLUE} /></View>
          <View style={{ flex: 1 }}>
            <RNText style={s.shopN} numberOfLines={2}>{n.title || 'NearKart notification'}</RNText>
            <RNText style={s.sub} numberOfLines={3}>{n.body || ''}</RNText>
            <RNText style={[s.sub, { marginTop: 4, fontSize: 11 }]}>{when(n.created_at)}</RNText>
          </View>
          {!n.is_read && <View style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: BLUE }} />}
          <Ionicons name='chevron-forward' size={17} color={MUTE} />
        </TouchableOpacity>
      ))}
      <TouchableOpacity onPress={load} disabled={loading} style={{ alignSelf: 'center', padding: 10 }}><RNText style={{ color: BLUE, fontWeight: '700' }}>{loading ? 'Refreshing…' : 'Refresh notifications'}</RNText></TouchableOpacity>
    </View>
  );
}
function BuyerNotifications({ session, shops, products, needLogin, onShop, onProduct, onOrders, onBack }) {
  const [os, setOs] = useState([]);
  const [khataReminders, setKhataReminders] = useState([]);
  const [ld, setLd] = useState(false);
  const [rateO, setRateO] = useState(null);
  const [reviews, , addReview] = useMyReviews(session);
  const load = useCallback(() => {
    if (!session) { setOs([]); setKhataReminders([]); return; }
    setLd(true);
    rpc('get_my_orders_paginated', { p_limit: 10, p_offset: 0 })
      .then((r) => setOs(unwrapList(r).map(normOrder))).catch(() => {});
    api('/rest/v1/notifications?type=eq.khata_payment_reminder&select=id,title,body,data,created_at,is_read&order=created_at.desc&limit=20')
      .then((r) => setKhataReminders(Array.isArray(r) ? r : []))
      .catch(() => setKhataReminders([]))
      .finally(() => setLd(false));
  }, [session]);
  useEffect(() => { load(); }, [load]);
  const offers = shops.filter((x) => x.offer);
  const newest = [...products].filter(inStock)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || ''))).slice(0, 8);
  const toRate = os.filter((o) => o.status === 'delivered' && !reviews[o.id]);
  const ICON = { new: '🧾', accepted: '✅', preparing: '👨‍🍳', ready: '🛍️', on_the_way: '🛵', delivered: '🎉', cancelled: '❌' };
  const empty = !offers.length && !newest.length && !os.length && !khataReminders.length;
  return (
    <View style={{ flex: 1 }}>
      <ScrollView style={{ backgroundColor: BG }} refreshControl={<RefreshControl refreshing={ld} onRefresh={load} />}>
        <Head title="Notifications" sub="Order updates, shop offers and important alerts" onBack={onBack} color={PINK} />
        {session ? <NotificationFeed onOpen={(data) => {
          if (data.order_id) onOrders();
          else if (data.product_id) { const product = products.find((x) => String(x.id) === String(data.product_id)); if (product) onProduct(product); }
          else if (data.shop_id) { const shop = shops.find((x) => String(x.id) === String(data.shop_id)); if (shop) onShop(shop); }
        }} /> : null}

        {khataReminders.length > 0 && (
          <View>
            <Text style={[s.h, s.sec]}>📒 Khata payment reminders</Text>
            {khataReminders.map((n) => (
              <NoteCard key={n.id} ic="📒" bg="#fff8e6"
                title={n.title || 'Khata payment reminder'}
                text={n.body || 'Your Khata payment is due.'}
                time={when(n.created_at)} />
            ))}
          </View>
        )}

        {toRate.length > 0 && (
          <View>
            <Text style={[s.h, s.sec]}>⭐ Rate your order</Text>
            {toRate.slice(0, 3).map((o) => (
              <NoteCard key={'r' + o.id} ic="⭐" bg="#fff8e6"
                title={'How was ' + (o.shops && o.shops.name ? o.shops.name : 'your order') + '?'}
                text={orderNo(o) + ' was delivered. Tell us about the product and the shop.'}
                time={o.updated_at ? when(o.updated_at) : when(o.created_at)}
                onPress={() => setRateO(o)}
                right={<Btn small t="Rate" onPress={() => setRateO(o)} style={{ backgroundColor: GOLD }} />} />
            ))}
          </View>
        )}

        <Text style={[s.h, s.sec]}>📦 Order updates</Text>
        {!session && (
          <View style={[s.card, { alignItems: 'center' }]}>
            <Text style={s.sub}>Login to see your order updates</Text>
            <Btn small t="Login" onPress={needLogin} style={{ marginTop: 8 }} />
          </View>
        )}
        {session && os.length === 0 && <Text style={[s.sub, { marginHorizontal: 14 }]}>No orders yet.</Text>}
        {os.slice(0, 6).map((o) => (
          <NoteCard key={o.id} ic={ICON[o.status] || '📦'} bg={o.status === 'cancelled' ? '#fdecef' : '#eef3ff'}
            title={orderNo(o) + ' · ' + (o.status === 'cancelled' ? 'Order cancelled' : (STEPS[o.status] || ['', ''])[0])}
            text={(o.shops && o.shops.name ? o.shops.name + ' · ' : '') + (o.status === 'cancelled' ? (o.cancel_reason || '') : (STEPS[o.status] || ['', ''])[1])}
            time={when(o.updated_at || o.created_at)} onPress={onOrders} />
        ))}

        <Text style={[s.h, s.sec]}>🎁 Shop offers</Text>
        {offers.length === 0 && <Text style={[s.sub, { marginHorizontal: 14 }]}>No offers right now.</Text>}
        {offers.map((x) => (
          <NoteCard key={'o' + x.id} ic="🎁" bg="#fff3e3" title={x.name + ': ' + x.offer}
            text={catLabel(x) + ' · ' + x.area} onPress={() => onShop(x)}
            right={<Photo url={x.photo_url} name={x.name} size={44} round />} />
        ))}

        <Text style={[s.h, s.sec]}>🆕 New products</Text>
        {newest.length === 0 && <Text style={[s.sub, { marginHorizontal: 14 }]}>No new products yet.</Text>}
        {newest.map((p) => (
          <NoteCard key={'p' + p.id} ic="🆕" bg="#eafaf0"
            title={p.name + ' · ' + money(p.price) + '/' + unitLabel(p.unit)}
            text={(p.shops ? p.shops.name : '') + (SHOP_CATS.includes(p.category) ? ' · ' + p.category : '') + ' · ' + qtyLabel(Number(p.online_qty), p.unit) + ' in stock'}
            onPress={() => onProduct(p)}
            right={<Photo url={p.image_url} name={p.name} size={52} />} />
        ))}
        {empty && !ld && <Text style={s.empty}>No notifications yet.</Text>}
        <View style={{ height: 30 }} />
      </ScrollView>
      {rateO && (
        <ReviewSheet o={rateO} onClose={() => setRateO(null)}
          onDone={(rv) => { addReview(rv.order_id, rv); setRateO(null); }} />
      )}
    </View>
  );
}

// ======================================================================
// BUYER: SAVED ADDRESS PAGE
// ======================================================================
function AddressPage({ profile, onSave, loc, onLoc, onBack }) {
  const [d, setD] = useState(profile);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [good, setGood] = useState(false);
  const save = async () => {
    if (busy) return;
    if (d.phone && !/^\d{10}$/.test(d.phone.trim())) { setGood(false); setMsg('Phone (10 digits)'); return; }
    if (d.pincode && !/^\d{6}$/.test(String(d.pincode).trim())) { setGood(false); setMsg('PIN Code must be 6 digits'); return; }
    setBusy(true); setMsg('');
    const m = await onSave(d);
    setBusy(false);
    if (m) { setGood(false); setMsg(m); } else { setGood(true); setMsg('✅ Saved'); }
  };
  return (
    <ScrollView keyboardShouldPersistTaps="handled" style={{ backgroundColor: BG }}>
      <View style={[s.head, { backgroundColor: DARK, paddingBottom: 56 }]}>
        <TouchableOpacity onPress={onBack}><Text style={{ color: '#e6eeff', fontSize: 16 }}>← Back</Text></TouchableOpacity>
        <Text style={s.headT}>Saved Addresses</Text>
        <Text style={{ color: '#e6eeff', marginTop: 2 }}>Used automatically at checkout</Text>
      </View>
      <TouchableOpacity onPress={onLoc} activeOpacity={0.85}
        style={[s.card, { marginTop: -36, flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: '#102b4d', borderColor: '#355675' }]}>
        <View style={[s.mic, { backgroundColor: '#0a203e', borderWidth: 1, borderColor: '#355675' }]}><RNText style={{ fontSize: 22 }}>📍</RNText></View>
        <View style={{ flex: 1 }}>
          <RNText style={{ color: '#f4f8ff', fontSize: 16, fontWeight: '800' }}>Delivery Location</RNText>
          <RNText style={{ color: '#c5d8ee', fontSize: 13, marginTop: 3 }} numberOfLines={2}>{loc && (loc.full || loc.area) ? (loc.full || loc.area) : trs('Select your location')}</RNText>
        </View>
        <RNText style={{ color: '#20c5d8', fontSize: 25, fontWeight: '800' }}>›</RNText>
      </TouchableOpacity>
      <View style={s.card}>
        <Text style={s.h}>🏠 My address</Text>
        <Field label="Your name" value={d.name} onChangeText={(v) => setD({ ...d, name: v })} autoCapitalize="words" />
        <Field label="Phone (10 digits)" value={d.phone} onChangeText={(v) => setD({ ...d, phone: v })}
          keyboardType="number-pad" maxLength={10} />
        <Field label="Full address" value={d.address} onChangeText={(v) => setD({ ...d, address: v })}
          multiline autoCapitalize="sentences" />
        <Field label="PIN Code (6 digits)" value={d.pincode || ''} onChangeText={(v) => setD({ ...d, pincode: v.replace(/\D/g, '').slice(0, 6) })} keyboardType="number-pad" maxLength={6} />
        <Msg t={msg} ok={good} />
        <View style={{ height: 8 }} />
        <Btn t={busy ? 'Please wait...' : 'Save profile'} onPress={save} disabled={busy} textColor="#06213d" style={{ minHeight: 50 }} />
      </View>
      <View style={{ height: 30 }} />
    </ScrollView>
  );
}

// ======================================================================
// SELLER: shop registration (used only after seller login)
//  - shop photo is uploaded from the gallery (no photo link)
//  - a shop can select MANY categories
// ======================================================================
function SellerSetup({ onCreated, onCancel, defaultArea }) {
   
  const [f, setF] = useState({ name: '', owner: '', phone: '', area: defaultArea || '', pincode: '',
    cats: SHOP_CATS.length ? [SHOP_CATS[0]] : [], photo: '' });
  const [shopLocation, setShopLocation] = useState(null);
  const [locBusy, setLocBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [pbusy, setPbusy] = useState(false);
  const [step, setStep] = useState(1);
  const [categoryQuery, setCategoryQuery] = useState('');
  const lock = useRef(false);
  const useCurrentLocation = async () => {
    if (locBusy || busy) return;
    setLocBusy(true); setMsg('');
    try {
      const found = await detectArea({ maxAccuracy: 30 });
      if (!Number.isFinite(Number(found.lat)) || !Number.isFinite(Number(found.lng))) {
        throw new Error('Could not get accurate GPS coordinates. Please try again.');
      }
      setShopLocation({ lat: Number(found.lat), lng: Number(found.lng) });
      setF((p) => ({ ...p, area: found.full || found.area || p.area, pincode: found.pincode || p.pincode }));
    } catch (e) {
      setShopLocation(null);
      setMsg(e.message || 'Could not detect current location. Turn on GPS and try again.');
    } finally {
      setLocBusy(false);
    }
  };
  const set = (k) => (v) => setF({ ...f, [k]: v });
  const toggleCat = (c) => {
    const has = f.cats.includes(c);
    if (has && f.cats.length === 1) return;
    setF({ ...f, cats: has ? f.cats.filter((x) => x !== c) : [...f.cats, c] });
  };
  const pickPhoto = async () => {
    setPbusy(true); setMsg('');
    try { const d = await pickShopPhoto(); if (d) setF((p) => ({ ...p, photo: d })); }
    catch (e) { setMsg(e.message || 'Could not open the gallery'); }
    setPbusy(false);
  };
  const save = async () => {
    if (busy || lock.current) return;
    if (!f.name.trim() || !f.owner.trim() || !f.area.trim() || !/^\d{10}$/.test(f.phone.trim()) || !/^\d{6}$/.test(f.pincode.trim())) { setMsg('Enter shop name, owner, 10-digit phone, area and valid 6-digit PIN Code'); return; }
    if (!shopLocation || !Number.isFinite(shopLocation.lat) || !Number.isFinite(shopLocation.lng)) {
      setMsg('Use Current Location is compulsory. Detect your shop GPS location before continuing.');
      return;
    }
    lock.current = true; setBusy(true); setMsg('');
    try {
      const uid = SESSION && SESSION.uid;
      if (!uid) throw new Error('Session expired. Please log in again.');
      await ensureSellerProfile(uid, { name: f.owner.trim(), phone: f.phone.trim(), area: f.area.trim(),
        address: f.area.trim(), email: SESSION.email });
      let shop = null;
      try {
        let ex = await shopRpc('mine');
        if (Array.isArray(ex)) ex = ex[0];
        if (ex && ex.id) shop = ex;
      } catch (e) {
        if (e.network || e.missingRpc) throw e;
      }
      if (!shop) {
        let r = await shopRpc('create', {
          p_name: f.name.trim(), p_owner_name: f.owner.trim(), p_phone: f.phone.trim(),
          p_area: f.area.trim(), p_category: f.cats.join(','), p_photo_url: f.photo || null,
          p_latitude: shopLocation.lat, p_longitude: shopLocation.lng, p_pincode: f.pincode.trim(),
        });
        if (Array.isArray(r)) r = r[0];
        if (r && r.id) shop = r;
        if (!shop) {
          try {
            let ex2 = await shopRpc('mine');
            if (Array.isArray(ex2)) ex2 = ex2[0];
            if (ex2 && ex2.id) shop = ex2;
          } catch (e) { /* handled below */ }
        }
      }
      if (!shop || !shop.id) throw new Error('Shop was not created. Please try again.');
      if (shop.owner_id && String(shop.owner_id) !== String(uid)) {
        throw new Error('Shop owner does not match the logged in account. Please log out and log in again.');
      }
      onCreated(shop);
    } catch (e) { setMsg(errMsg(e)); }
    lock.current = false; setBusy(false);
  };
  const validateDetails = () => {
    if (!f.name.trim() || !f.owner.trim() || !f.area.trim() || !/^\d{10}$/.test(f.phone.trim()) || !/^\d{6}$/.test(f.pincode.trim())) {
      setMsg('Enter shop name, owner, 10-digit phone, area and valid 6-digit PIN Code');
      return false;
    }
    if (!shopLocation || !Number.isFinite(shopLocation.lat) || !Number.isFinite(shopLocation.lng)) {
      setMsg('Use Current Location is compulsory. Detect your shop GPS location before continuing.');
      return false;
    }
    setMsg('');
    return true;
  };
  const visibleShopCategories = SHOP_CATS.filter((c) => String(c).toLowerCase().includes(categoryQuery.trim().toLowerCase()));
  return step === 1 ? (
    <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1, backgroundColor: BG }} contentContainerStyle={{ paddingBottom: 20 }}>
    <View style={s.card}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <Text style={s.h}>Shop Details</Text>
        <Tag t="STEP 1 OF 2" kind="b" />
      </View>
      <Text style={s.sub}>First add your shop information. You will choose shop categories on the next screen.</Text>
      <Text style={s.label}>Shop photo</Text>
      <PhotoPicker url={f.photo} name={f.name || 'S'} size={90} round onPick={pickPhoto} busy={pbusy}
        label="Upload shop photo" onRemove={() => setF({ ...f, photo: '' })} />
      <Field label="Shop name" value={f.name} onChangeText={set('name')} autoCapitalize="words" />
      <Field label="Owner name" value={f.owner} onChangeText={set('owner')} autoCapitalize="words" />
      <Field label="Phone number" value={f.phone} onChangeText={set('phone')} keyboardType="number-pad" maxLength={10} />
      <Text style={s.label}>Shop location (GPS required)</Text>
      <Btn t={locBusy ? 'Detecting location...' : shopLocation ? 'Current Location Added ✓' : 'Use Current Location'} onPress={useCurrentLocation} disabled={locBusy || busy} kind={shopLocation ? 'g' : 'o'} />
      <Text style={{ color: shopLocation ? GREEN : MUTE, fontSize: 12, marginTop: 6, marginBottom: 10 }}>
        {shopLocation ? 'GPS coordinates captured: ' + shopLocation.lat.toFixed(5) + ', ' + shopLocation.lng.toFixed(5) : 'Turn on GPS and allow location permission. This step is compulsory to register your shop.'}
      </Text>
      <Field label="Village / Area (from GPS; you can edit)" value={f.area} onChangeText={set('area')} autoCapitalize="words" />
      <Field label="Shop PIN Code (6 digits)" value={f.pincode} onChangeText={(v) => set('pincode')(v.replace(/\D/g, '').slice(0, 6))} keyboardType="number-pad" maxLength={6} />
      <Msg t={msg} />
      <Btn t="Continue · Choose Categories →" onPress={() => { if (validateDetails()) setStep(2); }} disabled={busy || locBusy} style={{ marginTop: 8, minHeight: 50 }} />
      {!!onCancel && <View style={{ marginTop: 8 }}><Btn kind="o" t="Log Out" onPress={onCancel} /></View>}
    </View>
    </ScrollView>
  ) : (
    <View style={{ flex: 1, backgroundColor: BG }}>
      <View style={{ paddingHorizontal: 16, paddingTop: 18, paddingBottom: 14 }}>
        <TouchableOpacity onPress={() => { setMsg(''); setStep(1); }} style={{ alignSelf: 'flex-start', paddingVertical: 7, paddingRight: 14 }}>
          <RNText style={{ color: '#dceaff', fontSize: 15, fontWeight: '700' }}>← Back to shop details</RNText>
        </TouchableOpacity>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 8 }}>
          <Text style={[s.headT, { fontSize: 23, flex: 1 }]}>Choose Shop Categories</Text>
          <Tag t="STEP 2 OF 2" kind="b" />
        </View>
        <Text style={[s.sub, { marginTop: 5 }]}>Select every category that your shop sells. Buyers will find your shop under each selected category.</Text>
        <View style={{ marginTop: 14, backgroundColor: SURFACE, borderWidth: 1, borderColor: LINE, borderRadius: 14, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center' }}>
          <Ionicons name="search-outline" size={19} color={MUTE} />
          <RNTextInput allowFontScaling={false} value={categoryQuery} onChangeText={setCategoryQuery} placeholder="Search categories" placeholderTextColor={MUTE}
            style={{ flex: 1, color: INK, paddingVertical: 12, paddingHorizontal: 9, fontSize: 15 }} />
          {!!categoryQuery && <TouchableOpacity onPress={() => setCategoryQuery('')}><Ionicons name="close-circle" size={19} color={MUTE} /></TouchableOpacity>}
        </View>
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 12 }}>
          <Text style={[s.sub, { color: '#d9e8fa' }]}>Your selected categories</Text>
          <Tag t={String(f.cats.length) + ' selected'} kind={f.cats.length ? 'g' : 'y'} />
        </View>
      </View>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: 14, paddingBottom: 18 }}>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: 10 }}>
          {visibleShopCategories.map((c) => {
            const selected = f.cats.includes(c);
            const meta = catMeta(c);
            return (
              <TouchableOpacity key={c} activeOpacity={0.82} onPress={() => toggleCat(c)}
                style={{ width: '48%', minHeight: 112, borderRadius: 16, padding: 13, marginBottom: 2,
                  backgroundColor: selected ? '#173e62' : SURFACE, borderWidth: selected ? 2 : 1,
                  borderColor: selected ? GREEN : LINE, justifyContent: 'space-between' }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                  <View style={{ width: 42, height: 42, borderRadius: 13, backgroundColor: '#0b203b', alignItems: 'center', justifyContent: 'center' }}>
                    <Ionicons name={meta.ic || categoryIconName(c)} size={23} color={selected ? GREEN : '#c9def4'} />
                  </View>
                  <Ionicons name={selected ? 'checkmark-circle' : 'ellipse-outline'} size={22} color={selected ? GREEN : '#829bb8'} />
                </View>
                <Text style={{ color: INK, fontSize: 14, fontWeight: '800', marginTop: 12 }} numberOfLines={2}>{c}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
        {visibleShopCategories.length === 0 && <Text style={s.empty}>No categories match your search.</Text>}
        <Msg t={msg} />
        <Btn t={busy ? 'Creating your shop...' : '✓ Create My Shop'} onPress={save} disabled={busy || f.cats.length === 0}
          style={{ marginTop: 18, minHeight: 52 }} />
        <Text style={{ color: MUTE, fontSize: 11, textAlign: 'center', marginTop: 9 }}>You can manage your shop categories later from your Seller Profile.</Text>
      </ScrollView>
    </View>
  );
}

function SellerSetupScreen({ defaultArea, onCreated, onLogout, loadErr }) {
  return (
    <View style={{ flex: 1, backgroundColor: BG }}>
      <View style={[s.head, { paddingBottom: 24, backgroundColor: PURPLE }]}>
        <Logo size={28} />
        <Text style={[s.headT, { marginTop: 12 }]}>Establish Your Local Business Presence</Text>
        <Text style={{ color: '#e6eeff', marginTop: 4 }}>Sell your products online and reach shoppers near you</Text>
      </View>
      <Msg t={loadErr} />
      <SellerSetup defaultArea={defaultArea} onCreated={onCreated} onCancel={onLogout} />
    </View>
  );
}
// ======================================================================
// PROFILE (guest and buyer use the SAME design)
// - guest           : login card + business card ("Create a Shop Profile" -> seller login)
// - logged-in buyer : account card + colourful tiles + Log Out, NO business card
// ======================================================================

function DeleteAccountPage({ onBack, onDeleted }) {
  const [email, setEmail] = useState(SESSION && SESSION.email ? SESSION.email : '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const removeAccount = async () => {
    const address = String(email || '').trim().toLowerCase();
    if (!address || !address.includes('@')) { setMsg('Enter the email linked to your NearKart account.'); return; }
    if (!password) { setMsg('Enter your current password to verify your identity.'); return; }
    if (!SESSION || !SESSION.uid) { setMsg('Please log in again.'); return; }
    if (address !== String(SESSION.email || '').trim().toLowerCase()) { setMsg('The email does not match your signed-in account.'); return; }
    setBusy(true); setMsg('');
    try {
      const verified = await raw('/auth/v1/token?grant_type=password', { method: 'POST', body: { email: address, password } });
      if (!verified || !verified.access_token || !verified.user || verified.user.id !== SESSION.uid) throw new Error('Email or password verification failed.');
      const response = await fetch(URL_ + '/functions/v1/delete-my-account', {
        method: 'POST',
        headers: { apikey: KEY, Authorization: 'Bearer ' + verified.access_token, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.ok !== true) throw new Error(result.error || 'Account deletion could not be completed.');
      SESSION = null;
      await sessionStore.del();
      setPassword('');
      Alert.alert('Account deleted', 'Your NearKart account and eligible personal data have been deleted.', [
        { text: 'OK', onPress: () => { if (onDeleted) onDeleted(); } }
      ]);
    } catch (e) { setMsg(errMsg(e)); }
    finally { setBusy(false); }
  };
  const confirmDelete = () => Alert.alert(
    'Permanently delete account?',
    'This cannot be undone. Your shop and its own products, account profile and eligible order records will be removed. Pending orders, refunds or unpaid Khata balances must be settled first. Records that must be retained by law may be kept.',
    [{ text: 'Cancel', style: 'cancel' }, { text: 'Verify & Delete', style: 'destructive', onPress: removeAccount }]
  );
  return (
    <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1, backgroundColor: BG }}>
      <Head title="Delete Account" sub="Verify your email and password" color={RED} onBack={onBack} />
      <View style={s.card}>
        <Text style={s.h}>⚠️ Permanent account deletion</Text>
        <Text style={s.sub}>Enter the email and current password for this NearKart account. Your password is used only for Supabase sign-in verification and is never stored by NearKart.</Text>
        <View style={{ height: 12 }} />
        <Text style={s.label}>Email address</Text>
        <TextInput style={s.input} value={email} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" autoCorrect={false} placeholder="you@example.com" />
        <Text style={s.label}>Current password</Text>
        <TextInput style={s.input} value={password} onChangeText={setPassword} secureTextEntry autoCapitalize="none" placeholder="Enter your password" />
        <Msg t={msg} />
        <Btn kind="r" t={busy ? 'Please wait…' : 'Permanently Delete Account'} onPress={confirmDelete} disabled={busy} style={{ marginTop: 10 }} />
      </View>
      <View style={[s.card, { marginBottom: 30 }]}>
        <Text style={s.h}>Terms & Conditions</Text>
        <Text style={s.sub}>• Only successfully Delivered orders count toward Seller Lifetime Orders.</Text>
        <Text style={[s.sub, { marginTop: 7 }]}>• Closed order details may be automatically deleted monthly. Khata order snapshots, payments and outstanding balances are maintained separately.</Text>
        <Text style={[s.sub, { marginTop: 7 }]}>• Pending orders, payment disputes, refunds and unpaid Khata balances must be resolved before account deletion.</Text>
        <Text style={[s.sub, { marginTop: 7 }]}>• Shared catalogue records and other users’ information are not deleted with your account. Certain transaction records may be retained where legally required.</Text>
        <Text style={[s.sub, { marginTop: 7 }]}>• Account deletion is permanent and cannot be reversed.</Text>
      </View>
    </ScrollView>
  );
}

function Profile({ session, needLogin, onPartner, onLogout, onDelete, onOrders, lang, onLang, profile, loc, onLoc,
  onAddr, onSupport, onNotif, onKhata, onPrivacy, onWishlist, onRecent }) {
  const guest = !session;
  const display = profile.name || (session ? session.email : 'Guest');
  const langName = (LANGS.find((l) => l[0] === lang) || LANGS[0])[1];
  const locText = loc && (loc.full || loc.area) ? (loc.full || loc.area) : 'Select your location';
  const [profilePromotions, setProfilePromotions] = useState([]);
  useEffect(() => {
    let live = true;
    const now = encodeURIComponent(new Date().toISOString());
    Promise.all([
      api('/rest/v1/offers?select=id,shop_id,title,description,discount_percent,end_at,image_url&is_active=eq.true&approval_status=eq.approved&end_at=gt.' + now + '&order=created_at.desc&limit=12').catch(() => []),
      api('/rest/v1/shop_promotions?select=id,shop_id,title,description,banner_url,placement,ends_at&is_active=eq.true&starts_at=lte.' + now + '&ends_at=gt.' + now + '&order=priority.desc&limit=8').catch(() => [])
    ]).then(([offers, promotions]) => { if (live) setProfilePromotions([...(Array.isArray(promotions) ? promotions.map(x => ({...x, _kind:'promotion'})) : []), ...(Array.isArray(offers) ? offers.map(x => ({...x, _kind:'offer'})) : [])]); });
    return () => { live = false; };
  }, [session && session.id]);

  return (
    <ScrollView keyboardShouldPersistTaps="handled" style={{ backgroundColor: BG }}>
      {/* hero */}
      <View style={[s.head, { paddingBottom: 70, alignItems: 'center' }]}>
        <View style={{ width: 84, height: 84, borderRadius: 42, backgroundColor: 'rgba(255,255,255,0.18)',
          alignItems: 'center', justifyContent: 'center', borderWidth: 3, borderColor: LIME }}>
          <RNText style={{ fontSize: guest ? 40 : 38, color: '#fff', fontWeight: '800' }}>
            {guest ? '👤' : String(display)[0].toUpperCase()}
          </RNText>
        </View>
        <RNText style={{ color: '#fff', fontSize: 24, fontWeight: '800', marginTop: 12 }} numberOfLines={1}>
          {guest ? trs('Guest') : display}
        </RNText>
        <RNText style={{ color: '#cfdcf7', marginTop: 4, textAlign: 'center' }} numberOfLines={1}>
          {guest ? trs('Login or sign up to continue') : session.email}
        </RNText>
      </View>

      {/* login card (guest) / account card (buyer), overlapping the hero */}
      {guest ? (
        <View style={[s.card, { marginTop: -48, padding: 18 }]}>
          <Text style={s.h}>Welcome to NearKart</Text>
          <Text style={[s.sub, { marginBottom: 12 }]}>Your neighbourhood, your marketplace.</Text>
          <Btn t="Login" onPress={needLogin} style={{ minHeight: 50 }} />
        </View>
      ) : (
        <View style={[s.card, { marginTop: -48, padding: 18 }]}>
          <Text style={s.h}>Welcome to NearKart</Text>
          <RNText style={{ color: INK, marginTop: 2 }}>
            {profile.phone ? '📞 +91 ' + profile.phone : '📞 —'}
          </RNText>
          <RNText style={{ color: INK, marginTop: 6 }} numberOfLines={2}>
            {'📍 ' + (loc && (loc.full || loc.area) ? (loc.full || loc.area) : '—')}
          </RNText>
          {!!profile.address && (
            <RNText style={{ color: MUTE, marginTop: 6 }} numberOfLines={2}>{'🏠 ' + profile.address}</RNText>
          )}
        </View>
      )}

      <View style={[s.card, { marginTop: 14 }]}>
        <View style={s.rowB}><Text style={s.h}>🎁 Offers & Promotions</Text><RNText style={{ color: MUTE, fontSize: 11 }}>Live</RNText></View>
        {profilePromotions.length === 0 ? <Text style={s.sub}>New offers from nearby shops will appear here.</Text> :
          profilePromotions.map((item) => (
            <View key={item._kind + item.id} style={{ paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: LINE }}>
              {!!(item.banner_url || item.image_url) && <Image source={{ uri: item.banner_url || item.image_url }} style={{ width: '100%', height: 112, borderRadius: 12, marginBottom: 8 }} resizeMode="cover" />}
              <Text style={{ color: INK, fontWeight: '900', fontSize: 15 }}>{item.title || 'Special offer'}</Text>
              {!!item.description && <Text style={s.sub}>{item.description}</Text>}
              {!!item.discount_percent && <Text style={{ color: PINK, fontWeight: '900', marginTop: 4 }}>{item.discount_percent}% OFF</Text>}
              <Text style={{ color: MUTE, fontSize: 10, marginTop: 3 }}>{item._kind === 'promotion' ? 'NearKart promoted shop' : 'Shop offer · Admin approved'}</Text>
            </View>
          ))}
      </View>

      {/* colourful tiles - each one opens its own page */}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between',
        paddingHorizontal: 14, marginTop: 4 }}>
        <ProfTile ic="📦" bg="#fff0d6" title="My Orders"
          sub={guest ? 'Login or sign up to continue' : 'Track live orders and view past purchases'}
          onPress={guest ? needLogin : onOrders} />
        <ProfTile ic="♡" bg="#fde4ea" title="Wishlist" sub="Your saved favourite products" onPress={onWishlist} />
        <ProfTile ic="🕘" bg="#e8f0ff" title="Recently Viewed" sub="Products you looked at recently" onPress={onRecent} />
          <ProfTile ic="📒" bg="#fff0d6" title="My Khata"
  sub={guest ? 'Login or sign up to continue' : 'View credit balance and payment history'}
  onPress={guest ? needLogin : onKhata} />
        <ProfTile ic="🔔" bg="#fde4ea" title="Notifications" sub="Orders, offers & new products" onPress={onNotif} />
        <ProfTile ic="📍" bg="#e8f0ff" title="Delivery Location" sub={locText} onPress={onLoc} />
        {!guest && (
          <ProfTile ic="🏠" bg="#e6e8ff" title="Saved Addresses" sub={profile.address || 'Full address'} onPress={onAddr} />
        )}
        <ProfTile ic="🌐" bg="#d9f6ff" title="Language" sub={langName} onPress={() => onLang('pick')} />
        <ProfTile ic="🎧" bg="#dcf5e9" title="Customer Support" sub={SUPPORT_PHONE} onPress={onSupport} />
        <ProfTile ic="🔒" bg="#e3ecff" title="Privacy Policy" sub="How NearKart uses your information" onPress={onPrivacy} />
        {!guest && (
          <>
            <ProfTile ic="🗑️" bg="#fdecef" title="Delete Account" sub="Permanently remove your NearKart account" onPress={onDelete} danger />
            <ProfTile ic="↪" bg="#fdecef" title="Log Out" sub="End shopping session" onPress={onLogout} danger />
          </>
        )}
      </View>

      {/* business card (guest only) */}
      {guest && (
        <View style={{ paddingHorizontal: 14, marginTop: 6 }}>
          <GradientBox style={{ borderRadius: 26, padding: 20 }}>
            <RNText style={{ fontSize: 34 }}>🏪</RNText>
            <Text style={{ fontSize: 24, fontWeight: '800', color: INK, marginTop: 6, lineHeight: 30 }}>
              Establish Your Local Business Presence
            </Text>
            <Text style={{ color: INK, marginTop: 8, lineHeight: 21 }}>
              Create your unique shop profile and connect directly with local customers. A simple process to list your products and take orders.
            </Text>
            <TouchableOpacity onPress={onPartner} activeOpacity={0.85}
              style={{ backgroundColor: SURFACE, borderRadius: 16, paddingVertical: 15, marginTop: 16,
                alignItems: 'center', flexDirection: 'row', justifyContent: 'center', gap: 8 }}>
              <Text style={{ color: BLUE, fontWeight: '800', fontSize: 17 }}>Create a Shop Profile</Text>
              <RNText style={{ fontSize: 20 }}>🏡✏️</RNText>
            </TouchableOpacity>
          </GradientBox>
        </View>
      )}
      <View style={{ height: 30 }} />
    </ScrollView>
  );
}

// ======================================================================
// SELLER (PARTNER HUB)
// ======================================================================
function useOrders(shopId) {
  const [os, setOs] = useState([]);
  const [err, setErr] = useState('');
  const [limit, setLimit] = useState(SPAGE);
  const limRef = useRef(SPAGE);
  limRef.current = limit;
  const prev = useRef(null);
  const [alertMsg, setAlertMsg] = useState('');
  const load = useCallback(async () => {
    try {
      const r = await rpc('get_shop_orders_paginated', { p_shop_id: shopId, p_limit: limRef.current, p_offset: 0 });
      const list = unwrapList(r).map(normOrder);
      setOs(list); setErr('');
      const n = list.filter((o) => o.status === 'new').length;
      if (prev.current !== null && n > prev.current) { if (PREF.vib) Vibration.vibrate([0, 300, 120,
        300]); setAlertMsg('🔔 New order received!'); }
      prev.current = n;
    } catch (e) { setErr(errMsg(e)); }
  }, [shopId]);
  useEffect(() => { load(); const t = setInterval(load, 10000); return () => clearInterval(t); }, [load, limit]);
  return { os, load, err, alertMsg, clearAlert: () => setAlertMsg(''), hasMore: os.length >= limit,
    loadMore: () => setLimit((l) => l + SPAGE) };
}

// +10 online stock with optimistic concurrency (update_shop_product_stock)
async function bumpStock(shop, p, reload) {
  try {
    await rpc('update_shop_product_stock', {
      p_shop_id: shop.id, p_product_id: p.id,
      p_online_qty: Number(p.online_qty) + 10, p_shop_qty: Number(p.shop_qty || 0),
      p_expected_version: p.stock_version,
    });
    reload();
    return '';
  } catch (e) {
    if (isConflict(e)) { reload(); return '⚠️ Stock was changed elsewhere. Latest stock loaded - please try again.'; }
    return errMsg(e);
  }
}
// save the shop offer / open flag (existing update_my_shop RPC)
async function saveShopPincode(shop, pincode) {
  const result = await newRpc('update_my_shop_pincode', { p_shop_id: shop.id, p_pincode: pincode });
  const row = Array.isArray(result) ? result[0] : result;
  if (!row || !row.id) throw new Error('Shop PIN Code could not be saved. Please try again.');
  return row;
}

async function patchShop(shop, setShop, b) {
  // Always send all six named arguments so PostgREST selects the
  // six-argument function unambiguously. False/null preserve existing
  // offer-expiry values unless the caller explicitly updates them.
  const body = {
    p_shop_id: shop.id,
    p_is_open: null,
    p_offer: null,
    p_update_offer: false,
    p_offer_end_date: null,
    p_update_offer_end_date: false,
  };

  if ('is_open' in b) body.p_is_open = b.is_open;

  if ('offer' in b) {
    body.p_offer = b.offer;
    body.p_update_offer = true;
  }

  if ('offer_end_date' in b) {
    body.p_offer_end_date = b.offer_end_date || null;
    body.p_update_offer_end_date = true;
  }

  let r = await shopRpc('update', body);
  if (Array.isArray(r)) r = r[0];

  setShop(r && r.id ? { ...shop, ...r } : { ...shop, ...b });
}

// Upload advertisement banners to the separate NearKart Images project.
async function uploadOfferPhoto(shop, photo) {
  if (!photo || !photo.dataUri) throw new Error('Advertisement photo data is missing. Please select the photo again.');
  const url = await uploadNearKartImage(photo.dataUri, 'ads');
  if (!url || typeof url !== 'string' || url.indexOf('https://') !== 0) {
    throw new Error('Advertisement photo upload did not return a valid image URL.');
  }
  return { url };
}

async function removeOfferPhoto(url) {
  if (!url || typeof url !== 'string') return;
  const marker = '/storage/v1/object/public/offer-media/';
  const at = url.indexOf(marker);
  if (at < 0) return;
  const path = url.slice(at + marker.length).split('/').map((x) => {
    try { return decodeURIComponent(x); } catch (e) { return x; }
  }).join('/');
  if (!path) return;
  try {
    await api('/auth/v1/user');
    await fetch(URL_ + '/storage/v1/object/offer-media', {
      method: 'DELETE',
      headers: { apikey: KEY, Authorization: 'Bearer ' + (SESSION && SESSION.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefixes: [path] }),
    });
  } catch (e) { /* best-effort cleanup of old banner */ }
}

async function publishShopAdvertisement(shop, setShop, offer, endDate, photo) {
  const cleanOffer = String(offer || '').trim();
  let imageUrl = shop.offer_image_url || null;
  let uploaded = null;
  if (cleanOffer && photo && photo.uri) {
    uploaded = await uploadOfferPhoto(shop, photo);
    imageUrl = uploaded.url;
  }
  if (!cleanOffer) imageUrl = null;
  try {
    await newRpc('update_my_shop_ad', {
      p_shop_id: shop.id, p_offer: cleanOffer || null,
      p_offer_end_date: cleanOffer ? (String(endDate || '').trim() || null) : null,
      p_offer_image_url: imageUrl,
    });
    setShop({ ...shop, offer: cleanOffer || null,
      offer_end_date: cleanOffer ? (String(endDate || '').trim() || null) : null,
      offer_image_url: imageUrl });
    if (shop.offer_image_url && shop.offer_image_url !== imageUrl) removeOfferPhoto(shop.offer_image_url);
  } catch (e) {
    if (uploaded) removeOfferPhoto(uploaded.url);
    throw e;
  }
}

function SellerDash({ shop, setShop, os, products, goTab, openOrder, reloadP, ordersErr, onBell, uiDesign = null }) {
  const { width: screenWidth } = useWindowDimensions();
  const compactHeader = screenWidth < 380;
  const uiPage = uiDesign?.config?.page || {};
  const uiRadius = Math.max(8, Math.min(28, Number(uiPage.border_radius) || 16));
  const [offer, setOffer] = useState(shop.offer || '');
  const [offerEndDate, setOfferEndDate] = useState(shop.offer_end_date || '');
  const [offerPhoto, setOfferPhoto] = useState(shop.offer_image_url ? { uri: shop.offer_image_url, dataUri: null } : null);
  const [shopPincode, setShopPincode] = useState(String(shop.pincode || '')); 
  const [pinBusy, setPinBusy] = useState(false);
  const savePin = async () => {
    if (!/^\d{6}$/.test(shopPincode)) { setMsg('Enter a valid 6-digit PIN Code'); return; }
    setPinBusy(true);
    try { const row = await saveShopPincode(shop, shopPincode); setShop(row); setMsg('✅ Shop PIN Code saved'); }
    catch (e) { setMsg(errMsg(e)); }
    finally { setPinBusy(false); }
  };
  const [adBusy, setAdBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const pickOfferPhoto = async () => {
    try {
      const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted) { setMsg('Gallery permission allow karo.'); return; }
      const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsEditing: true, aspect: [16, 9], quality: 0.72, base64: true });
      if (result.canceled || !result.assets?.[0]) return;
      const asset = result.assets[0];
      if (!asset.base64) { setMsg('Photo read nahi hui. Dobara select karo.'); return; }
      setOfferPhoto({ uri: asset.uri, dataUri: 'data:image/jpeg;base64,' + asset.base64 });
    } catch (e) { setMsg('Photo select nahi hui: ' + errMsg(e)); }
  };
  const publishAd = async () => {
    if (!offer.trim()) { setMsg('Offer text enter karo.'); return; }
    setAdBusy(true);
    try {
      await publishShopAdvertisement(shop, setShop, offer, offerEndDate, offerPhoto);
      setMsg('✅ Advertisement published');
    } catch (e) { setMsg(errMsg(e)); }
    finally { setAdBusy(false); }
  };
  const patch = async (b) => {
    try { await patchShop(shop, setShop, b); setMsg('✅ Saved'); } catch (e) { setMsg(errMsg(e)); }
  };
  const newOrdersCount = os.filter((o) => o.status === 'new').length;
  const [lifetimeOrdersCount, setLifetimeOrdersCount] = useState(0);
  useEffect(() => {
    let live = true;
    rpc('get_my_shop_lifetime_orders', { p_shop_id: shop.id })
      .then((r) => { if (live) setLifetimeOrdersCount(Number(Array.isArray(r) ? r[0] : r) || 0); })
      .catch(() => { if (live) setLifetimeOrdersCount(0); });
    return () => { live = false; };
  }, [shop.id, os]);
  const totalOrdersCount = lifetimeOrdersCount;
  const sales = os
    .filter((o) => o.status !== 'cancelled')
    .reduce((total, o) => total + Number(o.total || 0), 0);
  const lowP = products.filter((p) => p.active !== false && Number(p.online_qty) <= Number(p.low_alert || 5));
  const addStock = async (p) => { const m = await bumpStock(shop, p, reloadP); setMsg(m); };
  const stats = [
    ['🛍️', newOrdersCount, 'New Orders', '#e3ecff'],
    ['📋', totalOrdersCount, 'Lifetime Orders', '#fff0d6'],
    ['₹', money(sales), 'Total Sales', '#dcf5e1'],
    ['⭐', shop.rating > 0 ? shop.rating : '—', 'Shop Rating', '#fff3c4'],
  ];
  return (
    <ScrollView keyboardShouldPersistTaps="handled" style={{ backgroundColor: uiPage.background || BG }}>
      <View style={[s.head, { paddingBottom: 26, backgroundColor: uiPage.primary_color || uiPage.surface_color || undefined }]}>
        <View style={s.rowB}>
          <View style={{ flexDirection: 'row', gap: compactHeader ? 8 : 12, alignItems: 'center', flex: 1, minWidth: 0 }}>
            <Photo url={shop.photo_url} name={shop.name} size={compactHeader ? 48 : 56} round />
            <View style={{ flex: 1, minWidth: 0 }}>
              <RNText
                style={{ color: '#fff', fontSize: compactHeader ? 16 : 19, fontWeight: '800' }} numberOfLines={1} adjustsFontSizeToFit>{shop.name} ✔</RNText>
              <RNText style={{ color: '#cfdcf7', fontSize: compactHeader ? 11 : 13 }} numberOfLines={1}>{catLabel(shop)} · {shop.area}</RNText>
            </View>
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: compactHeader ? 5 : 9, flexShrink: 0 }}>
            <TouchableOpacity onPress={onBell} style={{ width: 40, height: 40, alignItems: 'center', justifyContent: 'center' }}>
              <RNText style={{ fontSize: compactHeader ? 21 : 24 }}>🔔</RNText>
              {newOrdersCount > 0 && <View style={s.badge}><RNText style={s.badgeT}>{newOrdersCount}</RNText></View>}
            </TouchableOpacity>
            <TouchableOpacity onPress={() => patch({ is_open: !shop.is_open })}
            style={[s.pill, { minHeight: 36, paddingHorizontal: compactHeader ? 8 : 12, backgroundColor: shop.is_open ? '#dcf5e1' : '#fbe0db' }]}>
            <Text
              style={{ fontWeight: '800', color: shop.is_open ? '#0a6b3f' : '#9a2314' }}>{shop.is_open ? '● Open' : '● Closed'}</Text>
          </TouchableOpacity>
        </View>
      </View>
      </View>
      <Msg t={msg} ok={msg.startsWith('✅')} />
      <Msg t={ordersErr} />
      <View style={[s.card, { backgroundColor: uiPage.surface_color || undefined, borderColor: uiPage.border_color || undefined, borderRadius: uiRadius }]}>
        <View style={{ marginBottom: 10 }}>
          <Text style={[s.h, { color: '#F3F7FF', fontSize: 19, marginBottom: 3 }]}>Shop Overview</Text>
          <Text style={{ color: '#75DCEB', fontSize: 11, fontWeight: '800', letterSpacing: 1 }}>TODAY AT YOUR SHOP</Text>
        </View>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between' }}>
          {stats.map(([ic, v, l, bg]) => <StatTile key={l} ic={ic} v={v} label={trs(l)} bg={bg} />)}
        </View>
      </View>
      <View style={[s.card, { backgroundColor: uiPage.surface_color || undefined, borderColor: uiPage.border_color || undefined, borderRadius: uiRadius }]}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 6 }}>
          <View style={{ width: 36, height: 36, borderRadius: 11, backgroundColor: 'rgba(32,197,223,0.14)', alignItems: 'center', justifyContent: 'center' }}><Ionicons name="location-outline" size={21} color={BLUE} /></View>
          <View style={{ flex: 1 }}>
            <Text style={[s.h, { color: '#F3F7FF', marginBottom: 1 }]}>Shop Area & PIN Code</Text>
            <Text style={{ color: '#B7CBE2', fontSize: 12 }}>PIN Code helps identify your shop's local postal area.</Text>
          </View>
        </View>
        <Field label="6-digit Shop PIN Code" value={shopPincode} onChangeText={(v) => setShopPincode(v.replace(/\D/g, '').slice(0, 6))} keyboardType="number-pad" maxLength={6} />
        <Btn t={pinBusy ? 'Saving...' : 'Save Shop PIN Code'} onPress={savePin} disabled={pinBusy} />
      </View>
      <View style={[s.card, { backgroundColor: uiPage.surface_color || undefined, borderColor: uiPage.border_color || undefined, borderRadius: uiRadius }]}>
        <View style={s.rowB}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 9, flex: 1 }}>
            <View style={{ width: 36, height: 36, borderRadius: 11, backgroundColor: 'rgba(32,197,223,0.14)', alignItems: 'center', justifyContent: 'center' }}><Ionicons name="megaphone-outline" size={20} color={BLUE} /></View>
            <Text style={[s.h, { color: '#F3F7FF', marginBottom: 0, flex: 1 }]}>Live Shop Advertisement</Text>
          </View>
          <Tag t={shop.offer ? 'Published' : 'Empty'} />
        </View>
        {!!shop.offer_image_url && <Image source={{ uri: shop.offer_image_url }} style={{ width: '100%', height: 145, borderRadius: 12, marginBottom: 10 }} resizeMode="cover" />}
        {!!shop.offer && <View style={s.adBox}>
          <RNText style={{ color: '#fff', fontWeight: '800', fontSize: 16 }}>{shop.offer}</RNText>
        </View>}
        <TouchableOpacity onPress={pickOfferPhoto} style={{ borderWidth: 1, borderStyle: 'dashed', borderColor: '#9aabbf', borderRadius: 12, minHeight: 86, alignItems: 'center', justifyContent: 'center', marginBottom: 10, overflow: 'hidden' }}>
          {offerPhoto?.uri ? <Image source={{ uri: offerPhoto.uri }} style={{ width: '100%', height: 110 }} resizeMode="cover" /> : <Text style={{ color: '#C5D8EE', fontSize: 13, fontWeight: '700' }}>＋ Select advertisement banner photo</Text>}
        </TouchableOpacity>
        <Field label="Offer (shown to customers)" value={offer} onChangeText={setOffer} placeholder="Weekend special: 20% OFF" autoCapitalize="sentences" />
        <Field label="Advertisement End Date (optional)" value={offerEndDate}
          onChangeText={setOfferEndDate} placeholder="YYYY-MM-DD (Example: 2026-12-31)" />
        <Btn t={adBusy ? 'Uploading…' : 'Publish Advertisement'} disabled={adBusy} onPress={publishAd} />
      </View>
      {lowP.length > 0 && (
        <View style={[s.card, { backgroundColor: '#122b4d', borderColor: '#ffb84d', borderWidth: 1.5 }]}>
          <Text style={[s.h, { color: '#ffd166' }]}>⚠️ Stock Alert · Action needed</Text>
          {lowP.slice(0, 4).map((p) => (
            <View key={p.id} style={s.prow}>
              <Photo url={p.image_url} name={p.name} size={40} />
              <View style={{ flex: 1 }}>
                <RNText style={{ color: '#f4f8ff', fontWeight: '800', fontSize: 14 }}>{p.name}</RNText>
                <Text style={{ color: '#c5d8ee', fontSize: 12, marginTop: 3 }}>{Number(p.online_qty) <= 0 ? 'Out of stock' : 'Only ' + qtyLabel(Number(p.online_qty), p.unit) + ' left'}</Text>
              </View>
              <Btn small t="+10" onPress={() => addStock(p)} />
            </View>
          ))}
        </View>
      )}
      <View style={[s.card, { backgroundColor: uiPage.surface_color || undefined, borderColor: uiPage.border_color || undefined, borderRadius: uiRadius }]}>
        <View style={s.rowB}>
          <View>
            <Text style={[s.h, { color: '#F3F7FF', marginBottom: 2 }]}>Recent Customer Orders</Text>
            <Text style={{ color: '#75DCEB', fontSize: 11, fontWeight: '700' }}>LATEST ACTIVITY</Text>
          </View>
          <TouchableOpacity onPress={() => goTab('orders')}>
            <Text style={s.link}>View All →</Text>
          </TouchableOpacity>
        </View>
        {os.length === 0 && <View style={{ alignItems: 'center', paddingVertical: 18, paddingHorizontal: 12, backgroundColor: '#102B4D', borderRadius: 14, borderWidth: 1, borderColor: '#294768' }}>
            <Ionicons name="receipt-outline" size={28} color={BLUE} />
            <Text style={{ color: '#D6E5F5', fontWeight: '700', marginTop: 7 }}>No customer orders yet</Text>
            <Text style={{ color: '#9FB6D0', fontSize: 12, marginTop: 3, textAlign: 'center' }}>New orders will appear here when customers place them.</Text>
          </View>}
        {os.slice(0, 3).map((o) => (
          <TouchableOpacity key={o.id} style={s.prow} onPress={() => openOrder(o.id)}>
            <View style={{ flex: 1 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Text style={s.shopN}>{orderNo(o)}</Text>
                <Tag t={STATUS[o.status] || o.status} kind={o.status === 'cancelled' ? 'r' : o.status === 'delivered' ? 'g' : 'b'} />
              </View>
              <RNText style={s.sub}>{o.customer_name} · {(o.order_items || []).length} items</RNText>
            </View>
            <View style={{ alignItems: 'flex-end' }}>
              <Text style={s.price}>{money(o.total)}</Text>
              <RNText style={s.sub}>{when(o.created_at)}</RNText>
            </View>
          </TouchableOpacity>
        ))}
      </View>
      <View style={{ height: 30 }} />
    </ScrollView>
  );
}
// ---------- Seller: order details ----------

function SellerDeliveryPartners({ shop, onBack }) {
  const [search, setSearch] = useState('');
  const [data, setData] = useState({ requests: [], partners: [] });
  const [assignments, setAssignments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState('');
  const [invites, setInvites] = useState([]);
  const [inviteName, setInviteName] = useState('');
  const [invitePhone, setInvitePhone] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteCodeInfo, setInviteCodeInfo] = useState(null);
  const load = async () => {
    setLoading(true);
    try {
      const [r, a, iv] = await Promise.all([
        rpc('seller_get_delivery_partners', { p_shop_id: shop.id, p_search: search.trim() || null }),
        rpc('seller_get_assigned_delivery_orders', { p_shop_id: shop.id }),
        rpc('seller_get_delivery_partner_invites', { p_shop_id: shop.id }).catch(() => [])
      ]);
      const x = Array.isArray(r) ? r[0] : r;
      setData({ requests: x?.requests || [], partners: x?.partners || [] });
      setAssignments(Array.isArray(a) ? a : (a?.data || []));
      setInvites(Array.isArray(iv) ? iv : (iv?.data || []));
      setMsg('');
    } catch (e) { setMsg(errMsg(e)); }
    finally { setLoading(false); }
  };
  useEffect(() => { load(); }, [shop.id, search]);
  const createInvite = async () => {
    if (!inviteName.trim() || !invitePhone.trim() || !inviteEmail.trim()) { setMsg('Enter partner name, phone number and email.'); return; }
    setBusy('invite'); setMsg(''); setInviteCodeInfo(null);
    try {
      const r = await rpc('seller_create_delivery_partner_invite', { p_shop_id: shop.id, p_name: inviteName.trim(), p_phone: invitePhone.trim(), p_email: inviteEmail.trim().toLowerCase() });
      const x = Array.isArray(r) ? r[0] : r;
      setInviteCodeInfo(x || null);
      setInviteName(''); setInvitePhone(''); setInviteEmail('');
      setMsg('Invitation created. Share this 4-digit code with your delivery partner now.');
      await load();
    } catch (e) { setMsg(errMsg(e)); }
    finally { setBusy(''); }
  };
  const unblockInvite = async (item) => {
    setBusy(item.invite_id); setMsg('');
    try {
      const r = await rpc('seller_unblock_delivery_partner_invite', { p_shop_id: shop.id, p_invite_id: item.invite_id });
      const x = Array.isArray(r) ? r[0] : r;
      setInviteCodeInfo({ ...(x || {}), email: item.email, partner_name: item.name });
      setMsg('New 4-digit code generated. Share it with your partner within 5 minutes.');
      await load();
    } catch (e) { setMsg(errMsg(e)); }
    finally { setBusy(''); }
  };
  const review = async (id, decision) => {
    setBusy(id);
    try {
      await rpc('seller_review_delivery_partner_request', { p_request_id: id, p_decision: decision });
      setMsg(decision === 'approve' ? '✅ Rider approved for your shop.' : 'Request rejected.');
      await load();
    } catch (e) { setMsg(errMsg(e)); }
    finally { setBusy(''); }
  };
  const manage = async (rider, action) => {
    const title = action === 'remove' ? 'Remove rider?' : action === 'suspend' ? 'Suspend rider?' : 'Restore rider?';
    Alert.alert(title, rider.name + ' · ' + rider.rider_code, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Continue', style: action === 'remove' ? 'destructive' : 'default', onPress: async () => {
        setBusy(rider.rider_id);
        try { await rpc('seller_manage_delivery_partner', { p_shop_id: shop.id, p_rider_id: rider.rider_id, p_action: action }); setMsg('✅ Rider list updated.'); await load(); }
        catch (e) { setMsg(errMsg(e)); }
        finally { setBusy(''); }
      }}
    ]);
  };
  return (
    <ScrollView keyboardShouldPersistTaps="handled" style={{ backgroundColor: BG }}>
      <SubHead title="Delivery Partners" sub={shop.name + ' · Shop-approved riders'} color={TEAL} onBack={onBack} />
      <View style={{ paddingHorizontal: 14, paddingTop: 12 }}>
        <TextInput value={search} onChangeText={setSearch} placeholder="Search rider name or Rider ID"
          placeholderTextColor="#8995a8" style={{ backgroundColor: SURFACE, borderWidth: 1, borderColor: LINE, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12, color: INK }} />
        <Msg t={msg} />
        <View style={[s.card, { marginTop: 12 }]}>
          <Text style={s.h}>＋ Add Delivery Partner</Text>
          <Text style={s.sub}>Invite a rider to {shop.name}. The 4-digit code expires in 5 minutes.</Text>
          <Field label="Delivery Partner Name" value={inviteName} onChangeText={setInviteName} />
          <Field label="Phone Number" value={invitePhone} onChangeText={setInvitePhone} keyboardType="phone-pad" />
          <Field label="Email Address" value={inviteEmail} onChangeText={setInviteEmail} keyboardType="email-address" />
          <Text style={[s.sub, { marginTop: 4 }]}>Shop: {shop.name}</Text>
          <Btn kind="g" t={busy === 'invite' ? 'Creating...' : 'Confirm & Generate 4-digit Code'} disabled={!!busy} onPress={createInvite} style={{ marginTop: 10 }} />
          {!!inviteCodeInfo?.code && <View style={{ marginTop: 12, padding: 14, borderRadius: 12, backgroundColor: 'rgba(32,197,223,0.12)', borderWidth: 1, borderColor: LINE, alignItems: 'center' }}>
            <Text style={s.sub}>Share this code with {inviteCodeInfo.partner_name || inviteCodeInfo.email || 'your partner'}</Text>
            <Text selectable style={{ color: BLUE, fontSize: 30, fontWeight: '900', letterSpacing: 7 }}>{inviteCodeInfo.code}</Text>
            <Text style={s.sub}>Valid for 5 minutes · {inviteCodeInfo.email || ''}</Text>
          </View>}
        </View>
        <View style={s.card}>
          <View style={s.rowB}><Text style={s.h}>Partner Invitations</Text><Tag t={String(invites.length)} kind="b" /></View>
          {invites.length === 0 && <Text style={s.sub}>No pending invitations.</Text>}
          {invites.map(item => <View key={item.invite_id} style={{ borderTopWidth: 1, borderTopColor: LINE, paddingTop: 10, marginTop: 10 }}>
            <Text style={s.shopN}>{item.name}</Text>
            <Text style={s.sub}>{item.email} · {item.phone}</Text>
            <Text style={s.sub}>{item.blocked && Number(item.attempt_count) >= 4 ? 'Blocked after 4 incorrect attempts' : item.expired ? 'Code expired' : 'Invitation active'} · Attempts: {item.attempt_count}/4</Text>
            {(item.blocked || item.expired) && <Btn kind="g" t={busy === item.invite_id ? 'Please wait...' : 'Unblock / Generate New Code'} disabled={!!busy} onPress={() => unblockInvite(item)} style={{ marginTop: 8 }} />}
          </View>)}
        </View>
        <View style={[s.card, { marginTop: 12 }]}>
          <View style={s.rowB}><Text style={s.h}>Rider Requests</Text><Tag t={String(data.requests.length)} kind="y" /></View>
          {loading && <Text style={s.sub}>Loading requests...</Text>}
          {!loading && data.requests.length === 0 && <Text style={s.sub}>No pending rider requests.</Text>}
          {data.requests.map(r => (
            <View key={r.request_id} style={{ borderTopWidth: 1, borderTopColor: LINE, paddingTop: 12, marginTop: 12 }}>
              <View style={s.rowB}>
                <View style={{ flex: 1 }}>
                  <Text style={s.shopN}>{r.name || 'Delivery Partner'}</Text>
                  <Text style={s.sub}>{r.rider_code} · {r.vehicle_type || 'Vehicle not added'}</Text>
                  <Text style={s.sub}>{r.total_deliveries || 0} deliveries · {Number(r.rating_count || 0) ? '★ ' + Number(r.rating || 0).toFixed(1) : 'No ratings yet'}</Text>
                </View>
                <Tag t={r.online_status ? 'Online' : 'Offline'} kind={r.online_status ? 'g' : 'y'} />
              </View>
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
                <Btn kind="g" t={busy === r.request_id ? 'Please wait' : 'Approve'} disabled={!!busy} style={{ flex: 1 }} onPress={() => review(r.request_id, 'approve')} />
                <Btn kind="r" t="Reject" disabled={!!busy} style={{ flex: 1 }} onPress={() => review(r.request_id, 'reject')} />
              </View>
            </View>
          ))}
        </View>
        <View style={s.card}>
          <View style={s.rowB}><Text style={s.h}>Assigned Rider List</Text><Tag t={String(assignments.length)} kind="b" /></View>
          {loading && <Text style={s.sub}>Loading active assignments...</Text>}
          {!loading && assignments.length === 0 && <Text style={s.sub}>No active rider assignments.</Text>}
          {assignments.map(a => (
            <View key={a.order_id} style={{ borderTopWidth: 1, borderTopColor: LINE, paddingTop: 10, marginTop: 10 }}>
              <View style={s.rowB}>
                <View style={{ flex: 1 }}>
                  <Text style={s.shopN}>{a.rider_name} · {a.rider_code}</Text>
                  <Text style={s.sub}>Order {a.order_id} · {a.customer_name || 'Customer'}</Text>
                  <Text style={s.sub}>{a.delivery_area || 'Delivery area not specified'} · {a.rider_rating && Number(a.rating_count)>0 ? '★ '+Number(a.rider_rating).toFixed(1) : 'No ratings yet'}</Text>
                </View>
                <Tag t={a.status === 'out_for_delivery' ? 'On the way' : a.status === 'preparing' ? 'Preparing' : 'Accepted'} kind="g" />
              </View>
            </View>
          ))}
        </View>
        <View style={s.card}>
          <View style={s.rowB}><Text style={s.h}>Approved Riders</Text><Tag t={String(data.partners.filter(x => x.status === 'approved').length)} kind="g" /></View>
          {loading && <Text style={s.sub}>Loading riders...</Text>}
          {!loading && data.partners.length === 0 && <Text style={s.sub}>No approved delivery partners yet.</Text>}
          {data.partners.map(r => (
            <View key={r.rider_id} style={{ borderTopWidth: 1, borderTopColor: LINE, paddingTop: 12, marginTop: 12 }}>
              <View style={s.rowB}>
                <View style={{ flex: 1 }}>
                  <Text style={s.shopN}>{r.name || 'Delivery Partner'}</Text>
                  <Text style={s.sub}>{r.rider_code} · {r.vehicle_type || 'Vehicle not added'}</Text>
                  <Text style={s.sub}>{r.completed_deliveries || 0} completed · {r.cancelled_deliveries || 0} cancelled</Text>
                  <Text style={s.sub}>{Number(r.rating_count || 0) > 0 ? '★ ' + Number(r.rating || 0).toFixed(1) + ' (' + r.rating_count + ' ratings)' : 'No buyer ratings yet'}</Text>
                </View>
                <Tag t={r.online_status ? 'Online' : 'Offline'} kind={r.online_status ? 'g' : 'y'} />
              </View>
              {r.status === 'suspended' ? (
                <Btn kind="g" t="Restore Rider" disabled={!!busy} onPress={() => manage(r, 'restore')} style={{ marginTop: 10 }} />
              ) : (
                <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
                  <Btn kind="o" t="Suspend" disabled={!!busy} style={{ flex: 1 }} onPress={() => manage(r, 'suspend')} />
                  <Btn kind="r" t="Remove" disabled={!!busy} style={{ flex: 1 }} onPress={() => manage(r, 'remove')} />
                </View>
              )}
            </View>
          ))}
        </View>
        <Text style={[s.sub, { marginBottom: 24 }]}>Only verified riders approved by this shop can be assigned to its home-delivery orders.</Text>
      </View>
    </ScrollView>
  );
}

function SellerOrderRiderAssignment({ order, shop, load }) {
  const [info, setInfo] = useState(null);
  const [partners, setPartners] = useState([]);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const orderStatus = String(order?.status || '').trim().toLowerCase().replace(/[\\s-]+/g, '_');
  const canAssign = ['accepted', 'preparing', 'ready', 'on_the_way', 'out_for_delivery'].includes(orderStatus);
  const refresh = async () => {
    try {
      if (!shop?.id) { setMsg('Shop information is unavailable. Reopen this order and try again.'); return; }
      const [a,b] = await Promise.all([
        rpc('seller_get_order_delivery_info', { p_order_id: order.id }),
        rpc('seller_get_delivery_partners', { p_shop_id: shop.id, p_search: null })
      ]);
      const x = Array.isArray(a) ? a[0] : a;
      const y = Array.isArray(b) ? b[0] : b;
      setInfo(x || { assigned: false });
      setPartners((y?.partners || []).filter(r => r.status === 'approved' && r.online_status && r.verification_status === 'verified'));
      setMsg('');
    } catch (e) { setMsg(errMsg(e)); }
  };
  useEffect(() => { refresh(); }, [order.id, shop?.id]);
  const assign = async (rider) => {
    if (busy) return;
    setBusy(true);
    setMsg('Assigning ' + (rider.name || 'rider') + '...');
    try {
      await rpc('seller_assign_delivery_partner', { p_order_id: order.id, p_rider_id: rider.rider_id });
      setMsg('✅ Rider assigned successfully. The order will now appear in the Rider app.');
      await refresh();
      load();
    } catch (e) {
      setMsg('Could not assign rider: ' + errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  if (order.pickup || !canAssign) return null;
  return (
    <View style={s.card}>
      <Text style={s.h}>🛵 Delivery Partner Assignment</Text>
      {!!info?.assigned && info.rider && (
        <View style={{ paddingVertical: 8 }}>
          <Text style={s.shopN}>{info.rider.name} · {info.rider.rider_code}</Text>
          <Text style={s.sub}>{info.rider.total_deliveries || 0} completed deliveries · {Number(info.rider.rating_count || 0) ? '★ ' + Number(info.rider.rating || 0).toFixed(1) : 'No ratings yet'}</Text>
          <Tag t="Assigned to this order" kind="g" />
        </View>
      )}
      {!info?.assigned && <Text style={s.sub}>{['on_the_way','out_for_delivery'].includes(orderStatus) ? 'This order is already marked Out for Delivery. Assign an approved online rider now so it appears in the Rider app.' : 'Select an online rider approved by your shop.'}</Text>}
      {!!msg && <Msg t={msg} />}
      {!info?.assigned && partners.map(r => (
        <TouchableOpacity key={r.rider_id} onPress={() => assign(r)} disabled={busy} style={{ borderTopWidth: 1, borderTopColor: LINE, paddingVertical: 10 }}>
          <View style={s.rowB}>
            <View style={{ flex: 1 }}>
              <Text style={s.shopN}>{r.name} · {r.rider_code}</Text>
              <Text style={s.sub}>{r.total_deliveries || 0} completed · {Number(r.rating_count || 0) ? '★ ' + Number(r.rating || 0).toFixed(1) : 'No ratings yet'}</Text>
            </View>
            <Tag t="Online" kind="g" />
          </View>
          <View style={{ marginTop: 8, alignSelf: 'flex-start' }}>
            <Btn small kind="g" t={busy ? 'Assigning...' : 'Assign Rider'} disabled={busy} onPress={() => assign(r)} />
          </View>
        </TouchableOpacity>
      ))}
      {!info?.assigned && partners.length === 0 && <Text style={s.sub}>No approved online riders available right now.</Text>}
    </View>
  );
}

function OrderDetails({ o, onBack, load, shop }) {
  const [err, setErr] = useState('');
  const [all, setAll] = useState(false);
  const [pinfo, reloadPay] = useOrderPay(o);
  const items = o.order_items || [];
  const shown = all ? items : items.slice(0, 3);
  const sub = items.reduce((t, i) => t + Number(i.price) * Number(i.qty), 0);
  const FLOW = flowOf(o);
  const idx = FLOW.indexOf(o.status);
  const nextKey = idx >= 0 && idx < FLOW.length - 1 ? FLOW[idx + 1] : null;
  const n = FLOW.length;
  const paid = isPaid(pinfo.status);
  const payRejected = isRejectedPay(pinfo.status);
  const po = o.pay === 'upi' && pinfo.status ? { ...o, payment_status: pinfo.status } : o;
  const act = async (st, why) => {
    try { await rpc('set_order_status', { p_order: o.id, p_status: stDB(st), p_reason: why || null }); setErr(''); load(); }
    catch (e) { setErr(errMsg(e)); }
  };
  const verifyPay = async (ok) => {
    try {
      await rpc('verify_order_payment', { p_order: o.id, p_verified: ok });
      setErr(''); reloadPay(); load();
    } catch (e) { setErr(errMsg(e)); }
  };
  const reject = () => Alert.alert(trs('Reject Order'), orderNo(o), [
    { text: trs('No'), style: 'cancel' },
    { text: trs('Yes'), onPress: () => act('cancelled', 'Rejected by shop') },
  ]);

  const BTNS = [
    ['accepted', '✓', 'Accept Order', GREEN, '#fff', '#bfe3cf'],
    ['reject', '✕', 'Reject Order', RED, '#fff', '#f6c4d0'],
    ['preparing', '▢', 'Start Preparing', BLUE, '#fff', '#c3d3f5'],
    ['ready', '☑', 'Mark as Ready', '#6a3fc2', '#fff', '#d8cdf3'],
    ['on_the_way', '🛵', 'Out for Delivery', ORANGE, '#fff', '#f5d9b8'],
    ['delivered', '✔', 'Mark as Delivered', GREEN, '#fff', '#bfe3cf'],
  ].filter((b) => b[0] === 'reject' || FLOW.includes(b[0]));
  return (
    <ScrollView style={{ backgroundColor: BG }}>
      <View style={[s.head, { paddingBottom: 20, backgroundColor: TEAL }]}>
        <View style={s.rowB}>
          <TouchableOpacity onPress={onBack}>
            <RNText style={{ color: '#fff', fontSize: 24 }}>←</RNText>
          </TouchableOpacity>
          <Tag t={STATUS[o.status] || o.status} kind={o.status === 'cancelled' ? 'r' : o.status === 'delivered' ? 'g' : 'b'} />
        </View>
        <Text style={s.headT}>Order Details</Text>
        <RNText style={{ color: '#e6eeff', marginTop: 2 }}>{orderNo(o)} · {when(o.created_at)}</RNText>
      </View>
      <Msg t={err} />

      <View style={[s.card, { flexDirection: 'row', alignItems: 'center', gap: 12 }]}>
        <View style={[s.mic, { borderRadius: 23, backgroundColor: '#e8f0ff' }]}>
          <RNText style={{ fontSize: 22 }}>👤</RNText>
        </View>
        <View style={{ flex: 1 }}>
          <RNText style={s.shopN}>{o.customer_name}</RNText>
          <RNText style={s.sub}>{o.phone}</RNText>
        </View>
        <Btn small kind="o" t="Call" onPress={() => callPhone(o.phone)} />
      </View>

      <View style={s.card}>
        <Text style={s.h}>Delivery Information</Text>
        <Text style={{ color: GREEN, fontWeight: '700' }}>{o.pickup ? '🏪 Pickup from shop' : '🏠 Home Delivery'}</Text>
        <RNText style={{ color: INK, marginTop: 6, lineHeight: 20 }}>{o.address}</RNText>
        {!o.pickup && <TouchableOpacity onPress={() => openMap(o.address)} style={{ marginTop: 8 }}>
          <Text style={s.link}>View on Map</Text>
        </TouchableOpacity>}
      </View>

      <SellerOrderRiderAssignment order={o} shop={shop} load={load} />

      {o.pay === 'upi' && (
        <View style={[s.card, { backgroundColor: SURFACE, borderColor: LINE }]}>
          <View style={s.rowB}>
            <Text style={s.h}>💳 UPI Payment</Text>
            {paid ? <Tag t="✔ Payment verified" kind="g" />
              : payRejected ? <Tag t="Payment not received" kind="r" />
                : <Tag t="Pending verification" kind="y" />}
          </View>
          <View style={s.rowB}>
            <Text style={s.sub}>UTR Number</Text>
            {pinfo.utr
              ? <RNText selectable style={{ color: INK, fontWeight: '800', fontSize: 16 }}>{pinfo.utr}</RNText>
              : <RNText style={{ color: RED, fontWeight: '700' }}>Not submitted yet</RNText>}
          </View>
          <View style={[s.rowB, { marginTop: 6 }]}>
            <Text style={s.sub}>Amount to receive</Text>
            <RNText style={{ color: GREEN, fontWeight: '800' }}>{money(o.total)}</RNText>
          </View>
          <Text style={[s.sub, { marginTop: 8 }]}>Check this UTR number in your UPI app / bank statement, then confirm the payment.</Text>
          {!!pinfo.utr && !paid && o.status !== 'cancelled' && (
            <View style={{ flexDirection: 'row', gap: 8, marginTop: 12 }}>
              <Btn kind="g" t="Payment verified" style={{ flex: 1.3 }} onPress={() => verifyPay(true)} />
              <Btn kind="r" t="Not received" style={{ flex: 1 }} onPress={() => verifyPay(false)} />
            </View>
          )}
          {paid && o.status !== 'cancelled' && (
            <View style={{ marginTop: 10 }}>
              <Btn small kind="o" t="Not received" onPress={() => verifyPay(false)} style={{ alignSelf: 'flex-start' }} />
            </View>
          )}
        </View>
      )}

      <View style={s.card}>
        <Text style={s.h}>Order Summary</Text>
        <View style={s.rowB}>
          <Text style={s.sub}>Items</Text>
          <RNText style={s.sub}>{items.length + ' ' + trs('Items')}</RNText>
        </View>
        <View style={[s.rowB, { marginTop: 6 }]}>
          <Text style={s.sub}>Subtotal</Text>
          <RNText style={s.sub}>{money(sub)}</RNText>
        </View>
        <View style={[s.rowB, { marginTop: 6 }]}>
          <Text style={s.sub}>Delivery Charge</Text>
          <RNText style={{ color: INK, fontWeight: '700' }}>
            {money(o.pickup ? 0 : Number(o.delivery_fee !== undefined && o.delivery_fee !== null ? o.delivery_fee : (o.deliveryFee !== undefined && o.deliveryFee !== null ? o.deliveryFee : Math.max(0, Number(o.total || 0) - Number(sub || 0)))))}
          </RNText>
        </View>
        <View style={[s.rowB, { marginTop: 10, paddingTop: 10, borderTopWidth: 1, borderTopColor: LINE }]}>
          <Text style={s.shopN}>Total Amount</Text>
          <RNText style={{ color: GREEN, fontWeight: '800', fontSize: 18 }}>{money(o.total)}</RNText>
        </View>
        <RNText style={[s.sub, { marginTop: 4 }]}>{payText(po)}</RNText>
        <View style={{ marginTop: 10, gap: 8 }}>
          <Btn kind="o" t="📄 Print / Save Bill PDF" onPress={() => printOrderInvoice(o, (shop && shop.name) || (o.shops && o.shops.name))} />
          <Btn kind="o" t="↗ Share Bill PDF" onPress={() => shareOrderInvoice(o, (shop && shop.name) || (o.shops && o.shops.name))} />
        </View>
      </View>

      <View style={s.card}>
        <View style={s.rowB}>
          <Text
            style={s.h}>Order Items ({items.length})</Text>{items.length > 3 && <TouchableOpacity onPress={() => setAll(!all)}>
            <Text style={s.link}>View All</Text>
          </TouchableOpacity>}</View>
        {shown.map((i) => (
          <View key={i.id} style={s.prow}>
            <Photo name={i.name} size={40} />
            <View style={{ flex: 1 }}>
              <RNText style={s.shopN}>{i.name}</RNText>
              {!!(i.variant_snapshot && i.variant_snapshot.label) && <RNText style={[s.sub, { color: BLUE }]}>{i.variant_snapshot.label}</RNText>}
              <RNText style={s.sub}>{qtyLabel(Number(i.qty), i.unit)} × {money(i.price)}</RNText>
            </View>
            <RNText style={s.price}>{money(i.price * i.qty)}</RNText>
          </View>
        ))}
        {!all && items.length > 3 && <RNText
          style={[s.sub, { marginTop: 6 }]}>... {items.length - 3} +</RNText>}
      </View>

      {o.status !== 'cancelled' ? (
        <View style={s.card}>
          <Text style={s.h}>Update Order Status</Text>
          <View style={{ height: 24, justifyContent: 'center', marginBottom: 4 }}>
            <View
              style={{ position: 'absolute', left: (50 / n) + '%', right: (50 / n) + '%', top: 11,
                height: 2, backgroundColor: '#d5dcea' }}>
              <View
                style={{ width: (idx <= 0 ? 0 : (idx / (n - 1)) * 100) + '%', height: 2, backgroundColor: BLUE }} />
            </View>
            <View style={{ flexDirection: 'row' }}>
              {FLOW.map((k, i) => (
                <View key={k} style={{ flex: 1, alignItems: 'center' }}>
                  <View
                    style={[s.sdot, i <= idx && { backgroundColor: BLUE, borderColor: BLUE }]}>{i < idx && <RNText
                      style={{ color: '#fff', fontSize: 11, fontWeight: '800' }}>✓</RNText>}</View>
                </View>
              ))}
            </View>
          </View>
          <View style={{ flexDirection: 'row', marginBottom: 14 }}>
            {FLOW.map((k, i) => (
              <View key={k} style={{ flex: 1, alignItems: 'center', paddingHorizontal: 1 }}>
                <Text
                  style={{ fontSize: 9, textAlign: 'center', color: i === idx ? BLUE : MUTE,
                    fontWeight: i === idx ? '800' : '500' }}>{SHORT[k]}</Text>
              </View>
            ))}
          </View>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between' }}>
            {BTNS.map(([k, ic, t, c, bg, bd]) => {
              const enabled = o.status !== 'delivered' && (k === 'reject' ? o.status === 'new' : k === nextKey);
              return (
                <TouchableOpacity
                  key={k}
                  disabled={!enabled}
                  onPress={() => (k === 'reject' ? reject() : act(k))}
                  style={[s.abtn, { backgroundColor: bg, borderColor: enabled ? bd : LINE,
                    opacity: enabled ? 1 : 0.45 }]}
                >
                  <RNText style={{ color: c, fontSize: 15, fontWeight: '800' }}>{ic}</RNText>
                  <Text style={{ color: c, fontWeight: '800', fontSize: 13, flexShrink: 1 }}>{t}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
          <Text style={[s.sub, { marginTop: 10 }]}>ⓘ Update the status as per the order progress.</Text>
        </View>
      ) : (
        <View style={s.card}>
          <Tag t="Order cancelled" kind="r" />
          {!!o.cancel_reason && <Text style={{ color: RED, marginTop: 8 }}>{o.cancel_reason}</Text>}
        </View>
      )}
      <View style={{ height: 30 }} />
    </ScrollView>
  );
}

function SellerOrders({ os, load, selId, setSel, err0, hasMore, loadMore, shop }) {
  const [tab, setTab] = useState('new');
  const [err, setErr] = useState('');
  const act = async (o, st, why) => {
    try { await rpc('set_order_status', { p_order: o.id, p_status: stDB(st), p_reason: why || null }); setErr(''); load(); }
    catch (e) { setErr(errMsg(e)); }
  };
  const reject = (o) => Alert.alert(trs('Reject'), orderNo(o), [
    { text: trs('No'), style: 'cancel' },
    { text: trs('Yes'), onPress: () => act(o, 'cancelled', 'Rejected by shop') },
  ]);
  const sel = selId ? os.find((x) => x.id === selId) : null;
  if (sel) return <OrderDetails o={sel} onBack={() => setSel(null)} load={load} shop={shop} />;
  const list = os.filter((o) => o.status === tab);
  return (
    <ScrollView style={{ backgroundColor: BG }}>
      <Head title="Seller Orders" sub="Real-time incoming orders" color={TEAL} />
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ padding: 14, paddingBottom: 4 }}>
        {ALL_ST.map((k) => <Chip key={k} color={TEAL} t={STATUS[k] + ' ' + os.filter((o) => o.status === k).length} on={tab === k} onPress={() => setTab(k)} />)}
      </ScrollView>
      <Msg t={err || err0} />
      {list.length === 0 && <Text style={s.empty}>No orders in this list.</Text>}
      {list.map((o) => (
        <TouchableOpacity key={o.id} style={[s.card, { borderLeftWidth: 5, borderLeftColor: o.status === 'new' ? ORANGE : o.status === 'cancelled' ? RED : o.status === 'delivered' ? GREEN : BLUE }]} onPress={() => setSel(o.id)} activeOpacity={0.85}>
          <View style={s.rowB}>
            <Text style={s.shopN}>{orderNo(o)}</Text>
            {o.status === 'new' ? <Tag t={'⏱ ' + minsLeft(o.created_at) + ' min left'} kind="y" /> : <Tag t={STATUS[o.status] || o.status} kind={o.status === 'cancelled' ? 'r' : 'b'} />}
          </View>
          <RNText style={[s.shopN, { marginTop: 8 }]}>{o.customer_name}</RNText>
          <RNText style={s.sub}>{o.pickup ? '🏪 ' + trs('Pickup') : '📍 ' + o.address}</RNText>
          <View style={[s.rowB, { marginTop: 8 }]}>
            <RNText
              style={s.sub}>{(o.order_items || []).length + ' ' + trs('Items')} · {when(o.created_at)} · {o.pay === 'upi' ? 'UPI' : o.pay === 'khata' ? 'Khata' : 'COD'}</RNText>
            <RNText style={[s.price, { color: GREEN }]}>{money(o.total)}</RNText>
          </View>
          {o.pay === 'upi' && (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 8 }}>
              <RNText style={s.sub}>{o.utr_number ? 'UTR: ' + o.utr_number : 'UTR: open the order to see it'}</RNText>
              {isPaid(o.payment_status) && <Tag t="✔ Payment verified" kind="g" sm />}
            </View>
          )}
          {o.status === 'new' && (
            <View style={{ flexDirection: 'row', gap: 8, marginTop: 12 }}>
              <Btn kind="g" t="Accept" style={{ flex: 1.3 }} onPress={() => act(o, 'accepted')} />
              <Btn kind="r" t="Reject" style={{ flex: 1 }} onPress={() => reject(o)} />
            </View>
          )}
        </TouchableOpacity>
      ))}
      {hasMore && <View style={{ padding: 14 }}><Btn kind="o" t="Load more" onPress={loadMore} /></View>}
      <View style={{ height: 30 }} />
    </ScrollView>
  );
}
// Seller voice entry for product names. Recognition runs in the selected device language.
function VoiceProductNameField({ value, onChange, label = 'Product name' }) {
  const [language, setLanguage] = useState('hi-IN');
  const [listening, setListening] = useState(false);
  const [voiceError, setVoiceError] = useState('');
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
  useEffect(() => {
    if (!listening || !SpeechRecognitionModule || !SpeechRecognitionModule.addListener) return undefined;
    const resultSub = SpeechRecognitionModule.addListener('result', event => {
      const results = Array.isArray(event && event.results) ? event.results : [];
      const transcript = results.map(item => item && item.transcript).filter(Boolean).join(' ').trim();
      if (transcript) changeRef.current(transcript);
    });
    const errorSub = SpeechRecognitionModule.addListener('error', event => {
      const code = event && event.error;
      const message = code === 'not-allowed'
        ? 'Microphone permission allow karo.'
        : code === 'language-not-supported'
          ? 'Is phone ke speech service mein ye language available nahi hai. Hindi ya English try karo.'
          : code === 'network'
            ? 'Voice recognition ke liye internet connection check karo.'
            : 'Voice clear nahi mili. Dobara try karo.';
      setVoiceError(message);
      setListening(false);
      activeSpeechStop = null;
    });
    const endSub = SpeechRecognitionModule.addListener('end', () => {
      setListening(false);
      activeSpeechStop = null;
    });
    return () => {
      try { resultSub && resultSub.remove && resultSub.remove(); } catch (e) {}
      try { errorSub && errorSub.remove && errorSub.remove(); } catch (e) {}
      try { endSub && endSub.remove && endSub.remove(); } catch (e) {}
    };
  }, [listening]);
  useEffect(() => () => {
    if (activeSpeechStop) {
      try { activeSpeechStop(); } catch (e) {}
      activeSpeechStop = null;
    }
  }, []);
  const toggleVoice = async () => {
    if (!SpeechRecognitionModule || !SpeechRecognitionModule.start) {
      setVoiceError('Voice typing is unavailable. Please update and rebuild NearKart.');
      return;
    }
    if (listening) {
      try { SpeechRecognitionModule.stop(); } catch (e) {}
      setListening(false);
      activeSpeechStop = null;
      return;
    }
    try {
      if (activeSpeechStop) activeSpeechStop();
      const permission = await SpeechRecognitionModule.requestPermissionsAsync();
      if (!permission || !permission.granted) {
        setVoiceError('Voice typing ke liye microphone permission allow karo.');
        return;
      }
      setVoiceError('');
      SpeechRecognitionModule.start({
        lang: language,
        interimResults: true,
        continuous: false,
        maxAlternatives: 1,
        addsPunctuation: false,
      });
      setListening(true);
      activeSpeechStop = () => {
        try { SpeechRecognitionModule.stop(); } catch (e) {}
        setListening(false);
      };
    } catch (e) {
      setListening(false);
      setVoiceError((e && e.message) || 'Voice typing start nahi ho payi. Dobara try karo.');
    }
  };
  return (
    <View style={{ marginBottom: 10 }}>
      <Field label={label} value={value} onChangeText={onChange} autoCapitalize="words" placeholder="Type or speak product name" />
      <Text style={[s.sub, { marginBottom: 6 }]}>Voice language / बोलने की भाषा</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 4 }}>
        <Chip t="हिन्दी" on={language === 'hi-IN'} color={TEAL} onPress={() => setLanguage('hi-IN')} />
        <Chip t="ଓଡ଼ିଆ" on={language === 'or-IN'} color={TEAL} onPress={() => setLanguage('or-IN')} />
        <Chip t="English" on={language === 'en-IN'} color={TEAL} onPress={() => setLanguage('en-IN')} />
        <TouchableOpacity onPress={toggleVoice} style={{ backgroundColor: listening ? RED : TEAL, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9, marginVertical: 4 }}>
          <Text style={{ color: '#fff', fontWeight: '900', fontSize: 12 }}>{listening ? '■ Stop listening' : '🎙 Speak'}</Text>
        </TouchableOpacity>
      </View>
      {!!voiceError && <Text style={{ color: RED, fontSize: 11, marginTop: 3 }}>{voiceError}</Text>}
      {listening && <Text style={{ color: TEAL, fontSize: 11, marginTop: 3 }}>Listening… product name bolo.</Text>}
    </View>
  );
}

// ---------- Seller: product add / edit sheet ----------
// Product categories are restricted to the categories the seller has saved for this shop.
// Product photos are uploaded from the gallery and shown to buyers.
function ProductForm({ shop, product, masterProduct, onClose, onDone }) {
  const p = product;
  const [shopCategoryRows, setShopCategoryRows] = useState([]);
  const [shopCategoryId, setShopCategoryId] = useState(p?.shop_category_id || '');
  const [productCategoryRows, setProductCategoryRows] = useState([]);
  const [productCategoryId, setProductCategoryId] = useState(p?.product_category_id || '');
  const sellerCategories = Array.from(new Set(shopCats(shop).map(normalizeCategoryName).filter((c) => SHOP_CATS.includes(c))));
  const [f, setF] = useState({
    name: p ? p.name : (masterProduct && masterProduct.name ? masterProduct.name : ''), brand: p ? (p.brand_name || '') : (masterProduct && masterProduct.brand_name ? masterProduct.brand_name : ''), cat: p && sellerCategories.includes(normalizeCategoryName(p.category)) ? normalizeCategoryName(p.category) : (masterProduct && sellerCategories.includes(normalizeCategoryName(masterProduct.category)) ? normalizeCategoryName(masterProduct.category) : (sellerCategories[0] || '')),  unit: p ? p.unit : (unitsForCategory(masterProduct?.category || sellerCategories[0] || '')[0] || 'piece'),
    price: p ? num(Number(p.price)) : '', op: p && p.original_price ? num(Number(p.original_price)) : '',
    discount: p && p.discount_percent ? String(p.discount_percent) : '',
offerUntil: p && p.offer_expires_at ? String(p.offer_expires_at).slice(0, 10) : '',
    oq: p ? num(Number(p.online_qty)) : '', sq: p ? num(Number(p.shop_qty || 0)) : '',
    low: p && p.low_alert ? num(Number(p.low_alert)) : '5',
    desc: p && p.description ? p.description : '',
    img: p && p.image_url ? p.image_url : (masterProduct && masterProduct.image_url ? masterProduct.image_url : ''),
  });
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [pbusy, setPbusy] = useState(false);
  const [useVariants, setUseVariants] = useState(false);
  const [variantRows, setVariantRows] = useState([]);
  const [templateOptions, setTemplateOptions] = useState([]);
  const [templateRows, setTemplateRows] = useState([]);
  const [variantType, setVariantType] = useState('General');
  const [variantsLoading, setVariantsLoading] = useState(false);
  const set = (k) => (v) => setF({ ...f, [k]: v });
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const rows = await api('/rest/v1/shop_shop_categories?select=shop_category_id,shop_categories(id,name,is_active)&shop_id=eq.' + encodeURIComponent(shop.id));
        const active = (Array.isArray(rows) ? rows : []).map(x => x.shop_categories).filter(x => x && x.is_active !== false);
        if (!live) return;
        setShopCategoryRows(active);
        const preferred = active.find(x => String(x.id) === String(p?.shop_category_id)) || active.find(x => normalizeCategoryName(x.name) === normalizeCategoryName(masterProduct?.category));
        if (preferred && !shopCategoryId) { setShopCategoryId(preferred.id); setF(old => ({ ...old, cat: normalizeCategoryName(preferred.name) })); }
      } catch (e) { if (live) setMsg('Shop categories load nahi hui: ' + errMsg(e)); }
    })();
    return () => { live = false; };
  }, [shop.id]);
  useEffect(() => {
    let live = true;
    (async () => {
      if (!shopCategoryId) { setProductCategoryRows([]); setProductCategoryId(''); return; }
      try {
        const rows = await api('/rest/v1/product_categories?select=id,name,shop_category_id,icon_name,image_url&shop_category_id=eq.' + encodeURIComponent(shopCategoryId) + '&is_active=eq.true&order=sort_order.asc,name.asc');
        if (live) {
          const active = Array.isArray(rows) ? rows : [];
          setProductCategoryRows(active);
          if (!active.some(x => String(x.id) === String(productCategoryId))) setProductCategoryId(p?.product_category_id && active.some(x => String(x.id) === String(p.product_category_id)) ? p.product_category_id : '');
        }
      } catch (e) { if (live) setMsg('Product categories load nahi hui: ' + errMsg(e)); }
    })();
    return () => { live = false; };
  }, [shopCategoryId]);
  useEffect(() => {
    let live = true;
    (async () => {
      setVariantsLoading(true);
      try {
        const templates = await api('/rest/v1/product_variant_templates?category_name=eq.' + encodeURIComponent(f.cat) + '&is_active=eq.true&select=product_type,options,image_url&order=product_type.asc');
        if (live) {
          const rows = Array.isArray(templates) ? templates : [];
          setTemplateRows(rows);
          const preferred = rows.find(x => x.product_type === variantType) || rows.find(x => x.product_type === 'General') || rows[0];
          if (preferred) { setVariantType(preferred.product_type); setTemplateOptions(preferred.options || []); }
          else setTemplateOptions([]);
        }
        if (p && p.id) {
          const rows = await api('/rest/v1/product_variants?product_id=eq.' + encodeURIComponent(p.id) + '&select=id,variant_label,attributes,unit,price,original_price,online_qty,shop_qty,active&order=created_at.asc');
          if (live && Array.isArray(rows) && rows.length) {
            setVariantRows(rows.map(v => ({ ...v, price: String(v.price), online_qty: String(v.online_qty), shop_qty: String(v.shop_qty || 0) })));
            setUseVariants(true);
          }
        }
      } catch (e) { if (live) setMsg(errMsg(e)); }
      finally { if (live) setVariantsLoading(false); }
    })();
    return () => { live = false; };
  }, [p && p.id, f.cat]);
  const pickPhoto = async () => {
    setPbusy(true); setMsg('');
    try { const d = await pickProductPhoto(); if (d) setF((x) => ({ ...x, img: d })); }
    catch (e) { setMsg(e.message || 'Could not open the gallery'); }
    setPbusy(false);
  };
  const save = async () => {
    if (busy) return;
    if (!String(f.img || '').trim()) { setMsg('Product photo select karo. Camera ya Gallery se clear product image upload karna zaroori hai.'); return; }
    const firstVariant = useVariants ? variantRows[0] : null;
    const price = useVariants ? Number(firstVariant && firstVariant.price) : Number(f.price);
    const oq = useVariants ? 0 : parseFloat(f.oq), sq = useVariants ? 0 : (parseFloat(f.sq) || 0);
    const op = f.op ? Number(f.op) : 0;
    if (useVariants && (!variantRows.length || variantRows.some(v => !String(v.variant_label || '').trim() || !(Number(v.price) > 0) || !Number.isFinite(Number(v.online_qty)) || Number(v.online_qty) < 0))) {
      setMsg('Har variant ka name, valid price aur stock enter karo.'); return;
    }
    const manualDiscount = !useVariants && f.discount ? Number(f.discount) : 0;
    const discount = manualDiscount > 0 ? manualDiscount : (op > price && price > 0 ? Math.round((op - price) / op * 100) : 0);
const offerUntil = f.offerUntil.trim();

if (!Number.isFinite(discount) || discount < 0 || discount > 90) {
  setMsg('Discount must be between 1 and 90 percent.');
  return;
}

// Validate expiry only when the seller is actually creating a discounted offer.
// A normal product (no discount) must never be blocked by an expiry date.
if (!useVariants && discount > 0 && offerUntil) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(offerUntil)) {
    setMsg('Enter offer last date in YYYY-MM-DD format.');
    return;
  }

  const [offerYear, offerMonth, offerDay] = offerUntil.split('-').map(Number);
  const expiryDate = new Date(offerYear, offerMonth - 1, offerDay);
  const isRealDate = expiryDate.getFullYear() === offerYear &&
    expiryDate.getMonth() === offerMonth - 1 &&
    expiryDate.getDate() === offerDay;
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  if (!isRealDate || expiryDate <= today) {
    setMsg('Offer last date must be a valid date after today.');
    return;
  }
}
    if (!f.name.trim() || !sellerCategories.includes(normalizeCategoryName(f.cat)) || !shopCategoryId || !productCategoryId || !(price > 0) || (!useVariants && (isNaN(oq) || oq < 0))) { setMsg(!sellerCategories.length ? 'First select a Shop Category in Manage Your Shop.' : !productCategoryRows.length ? 'Admin ne abhi is Shop Category ke andar Product Categories configure nahi ki hain.' : 'Choose Shop Category and Product Category, then enter product name, price and online stock.'); return; }
    if (!useVariants && f.op && (isNaN(op) || op < price)) { setMsg('Original price must be equal to or higher than the price'); return; }
    const prod = {
      name: f.name.trim(), brand_name: f.brand.trim() || null, category: f.cat, shop_category_id: shopCategoryId, product_category_id: productCategoryId, unit: f.unit, price,
      original_price: !useVariants && op > 0 ? op : null,
      discount_percent: useVariants ? 0 : discount,
offer_expires_at: !useVariants && discount > 0 && offerUntil ? offerUntil : null,
      description: f.desc.trim() || null,
      image_url: f.img || null,
      low_alert: parseFloat(f.low) > 0 ? parseFloat(f.low) : 5,
      active: p ? p.active !== false : true,
    };
    if (!p) { prod.online_qty = oq; prod.shop_qty = sq; }
    setBusy(true); setMsg('');
    try {
      const saved = await rpc('seller_save_product', { p_shop_id: shop.id, p_product_id: p ? p.id : null, p_product: prod });
      if (useVariants) {
        const variantPayload = variantRows.map(v => ({ id: v.id || null, variant_label: String(v.variant_label).trim(), attributes: v.attributes || {}, unit: v.unit || f.unit, price: Number(v.price), original_price: v.original_price ? Number(v.original_price) : null, online_qty: Number(v.online_qty || 0), shop_qty: Number(v.shop_qty || 0), active: v.active !== false }));
        await rpc('seller_save_product_variants', { p_shop_id: shop.id, p_product_id: (p ? p.id : (saved && (saved.id || saved.product_id))), p_variants: variantPayload });
      }
      else if (p && variantRows.length) {
        await rpc('seller_save_product_variants', { p_shop_id: shop.id, p_product_id: p.id, p_variants: [] });
      }
      if (!useVariants && p && (Math.abs(oq - Number(p.online_qty)) > 1e-9 || Math.abs(sq - Number(p.shop_qty || 0)) > 1e-9)) {
        let sv = saved && typeof saved === 'object' ? (Array.isArray(saved) ? saved[0] : saved) : null;
        if (sv && sv.product) sv = sv.product;
        const ver = sv && sv.stock_version !== undefined && sv.stock_version !== null ? sv.stock_version : p.stock_version;
        try {
          await rpc('update_shop_product_stock', { p_shop_id: shop.id, p_product_id: p.id,
            p_online_qty: oq, p_shop_qty: sq, p_expected_version: ver });
        } catch (e2) {
          if (isConflict(e2)) { onDone('⚠️ Product saved, but stock was changed elsewhere. Latest stock loaded - please set it again.'); setBusy(false); return; }
          throw e2;
        }
      }
      if (p?.image_url && p.image_url !== (f.img || null)) { try { await deleteNearKartImage(p.image_url); } catch (cleanupError) { console.log('Old product photo cleanup pending:', cleanupError.message); } }
      onDone(p ? '✅ Saved' : '✅ Product added');
    } catch (e) { setMsg(errMsg(e)); }
    setBusy(false);
  };
  return (
    <Sheet onClose={onClose}>
      <View style={s.rowB}>
        <Text style={s.h}>{p ? 'Edit product' : 'New product'}</Text>
        <TouchableOpacity onPress={onClose}>
          <Text style={{ color: MUTE }}>Close</Text>
        </TouchableOpacity>
      </View>
      <ScrollView keyboardShouldPersistTaps="handled" style={{ maxHeight: 460 }}>
        {!p && masterProduct && <View style={[s.card, { marginHorizontal: 0, marginTop: 8, flexDirection: 'row', alignItems: 'center', gap: 12 }]}>
          <Photo url={masterProduct.image_url} name={masterProduct.name} size={64} />
          <View style={{ flex: 1 }}><Text style={s.h}>{masterProduct.name}</Text><Text style={s.sub}>{masterProduct.category}</Text>{!!masterProduct.brand_name && <Text style={s.sub}>Brand: {masterProduct.brand_name}</Text>}<Text style={s.sub}>Add your shop's price and stock below.</Text></View>
        </View>}
        {(p || (masterProduct && masterProduct.manual) || (!masterProduct && !p)) && <>
          <VoiceProductNameField value={f.name} onChange={(v) => setF((x) => ({ ...x, name: v }))} />
          <Field label="Brand Name (optional)" value={f.brand} onChangeText={set('brand')} autoCapitalize="words" maxLength={120} placeholder="e.g. Amul, Tata, Parle" />
          
        </>}
        <Text style={s.label}>1. SHOP CATEGORY</Text>
        {shopCategoryRows.length ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginBottom: 10 }}>
          {shopCategoryRows.map(row => <Chip key={row.id} t={row.name} on={String(shopCategoryId) === String(row.id)} color={PURPLE} onPress={() => { setShopCategoryId(row.id); setProductCategoryId(''); setF(x => ({ ...x, cat: normalizeCategoryName(row.name), unit: unitsForCategory(row.name)[0] || x.unit })); }} />)}
        </View> : <Text style={{ color: ORANGE, fontSize: 12, marginBottom: 10 }}>Your shop has no active Shop Category mapping. Open Manage Your Shop and save your selected categories.</Text>}
        <Text style={s.label}>2. PRODUCT CATEGORY</Text>
        {productCategoryRows.length ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginBottom: 10 }}>
          {productCategoryRows.map(row => <Chip key={row.id} t={row.name} on={String(productCategoryId) === String(row.id)} color={TEAL} onPress={() => setProductCategoryId(row.id)} />)}
        </View> : <Text style={{ color: ORANGE, fontSize: 12, marginBottom: 10 }}>No Product Category configured under this Shop Category yet. Admin must map it first.</Text>}
        <Text style={s.label}>Product photo (required)</Text>
        <PhotoPicker url={f.img} name={f.name || 'P'} size={90} onPick={pickPhoto} busy={pbusy} label={f.img ? "Change product photo" : "Upload product photo"} onRemove={() => setF({ ...f, img: '' })} />
        <Text style={s.label}>Unit (how you sell it)</Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginBottom: 10 }}>{unitsForCategory(f.cat).map((u) => <Chip key={u} t={u} on={f.unit === u} onPress={() => set('unit')(u)} />)}</View>
        <View style={{ backgroundColor: '#102b4d', borderRadius: 14, borderWidth: 1, borderColor: LINE, padding: 12, marginBottom: 12 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <View style={{ flex: 1 }}><RNText style={{ color: INK, fontWeight: '900' }}>Sell with product variants</RNText><Text style={s.sub}>Different size, colour, storage, pack or unit = separate price and stock.</Text></View>
            <Switch value={useVariants} onValueChange={setUseVariants} trackColor={{ false: '#52647c', true: TEAL }} />
          </View>
          {variantsLoading && <SkeletonRows count={2} compact />}
          {!!templateRows.length && <View style={{ marginTop: 8 }}>
            <Text style={s.sub}>Product type / model:</Text>
            {templateRows.find(row => row.product_type === variantType)?.image_url ? <Image source={{ uri: templateRows.find(row => row.product_type === variantType).image_url }} style={{ width: 72, height: 72, borderRadius: 12, marginTop: 7, marginBottom: 6 }} resizeMode="cover" /> : null}
            <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>{templateRows.map((row, ri) => <Chip key={row.product_type || ri} t={row.product_type} on={variantType === row.product_type} color={PURPLE} onPress={() => { setVariantType(row.product_type); setTemplateOptions(row.options || []); }} />)}</View>
          </View>}
          {!!templateOptions.length && <View style={{ marginTop: 8 }}><Text style={s.sub}>Admin options for {f.cat} · {variantType} (tap a value to add it):</Text>{templateOptions.map((o, oi) => <View key={oi} style={{ marginTop: 7 }}><Text style={{ color: BLUE, fontWeight: '800', fontSize: 12 }}>{o.name}</Text><View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>{(o.values || []).map(value => <Chip key={String(value)} t={String(value)} on={false} onPress={() => { setUseVariants(true); setVariantRows(rows => [...rows, { variant_label: String(value), attributes: { [o.name]: value }, unit: f.unit, price: '', online_qty: '0', shop_qty: '0', active: true }]); }} />)}</View></View>)}</View>}
          {useVariants && <>
            <Btn small kind="o" t="+ Add variant" onPress={() => setVariantRows(rows => [...rows, { variant_label: '', attributes: {}, unit: f.unit, price: '', online_qty: '0', shop_qty: '0', active: true }])} style={{ marginTop: 10 }} />
            {variantRows.map((v, idx) => <View key={v.id || 'new-'+idx} style={{ borderTopWidth: 1, borderTopColor: LINE, marginTop: 10, paddingTop: 10 }}>
              <View style={s.rowB}><Text style={{ color: INK, fontWeight: '900' }}>Variant {idx + 1}</Text><TouchableOpacity onPress={() => setVariantRows(rows => rows.filter((_,i) => i !== idx))}><Text style={{ color: RED, fontWeight: '900' }}>Remove</Text></TouchableOpacity></View>
              <Field label="Variant name (e.g. 8GB / 128GB / Black)" value={String(v.variant_label || '')} onChangeText={value => setVariantRows(rows => rows.map((x,i) => i === idx ? { ...x, variant_label: value } : x))} />
              <View style={{ flexDirection: 'row', gap: 8 }}>
                <View style={{ flex: 1 }}><Field label="Price (₹)" value={String(v.price ?? '')} onChangeText={value => setVariantRows(rows => rows.map((x,i) => i === idx ? { ...x, price: value } : x))} keyboardType="decimal-pad" /></View>
                <View style={{ flex: 1 }}><Field label="Online stock" value={String(v.online_qty ?? '0')} onChangeText={value => setVariantRows(rows => rows.map((x,i) => i === idx ? { ...x, online_qty: value } : x))} keyboardType="decimal-pad" /></View>
              </View>
              <Field label="Unit (optional)" value={String(v.unit || f.unit)} onChangeText={value => setVariantRows(rows => rows.map((x,i) => i === idx ? { ...x, unit: value } : x))} />
              <Field label="Original price (optional)" value={String(v.original_price ?? '')} onChangeText={value => setVariantRows(rows => rows.map((x,i) => i === idx ? { ...x, original_price: value } : x))} keyboardType="decimal-pad" />
            </View>)}
          </>}
        </View>
        {!useVariants && <>
          <Field label={'Price (₹ per ' + unitLabel(f.unit) + ')'} value={f.price} onChangeText={set('price')} keyboardType="decimal-pad" />
          <Field label="Original price (₹, optional)" value={f.op} onChangeText={set('op')} keyboardType="decimal-pad" />
          {Number(f.op) > Number(f.price) && Number(f.price) > 0 && <View style={{ backgroundColor: '#123d50', borderColor: '#1b9c9b', borderWidth: 1, borderRadius: 12, padding: 10, marginBottom: 10 }}>
            <RNText style={{ color: '#8ff0d5', fontWeight: '900' }}>🔥 {Math.round((Number(f.op) - Number(f.price)) / Number(f.op) * 100)}% discount will be highlighted</RNText>
            <Text style={{ color: '#d0e6f2', fontSize: 12, marginTop: 3 }}>{money(Number(f.op))} → {money(Number(f.price))}</Text>
          </View>}
          <Field label="Offer Discount (%)" value={f.discount} onChangeText={set('discount')} keyboardType="number-pad" placeholder="Example: 20" />
          <Field label="Offer Last Date (optional, YYYY-MM-DD)" value={f.offerUntil} onChangeText={set('offerUntil')} placeholder="Example: 2026-12-31" />
          <Field label={'Online stock (' + unitLabel(f.unit) + ')'} value={f.oq} onChangeText={set('oq')} keyboardType="decimal-pad" />
          <Field label={'Shop stock (' + unitLabel(f.unit) + ', counter only)'} value={f.sq} onChangeText={set('sq')} keyboardType="decimal-pad" />
        </>}
        <Field label="Low stock alert at" value={f.low} onChangeText={set('low')} keyboardType="decimal-pad" />
        <Field label="Description (optional)" value={f.desc} onChangeText={set('desc')} multiline autoCapitalize="sentences" />
      </ScrollView>
      <Msg t={msg} />
      <View style={{ height: 8 }} />
      <Btn t={busy ? 'Please wait...' : p ? 'Save' : 'Add product'} onPress={save} disabled={busy}
        style={{ minHeight: 50 }} />
    </Sheet>
  );
}

// ---------- Seller: choose an Admin Master Product before adding to shop ----------
function MasterProductPicker({ products, shopCategories, onClose, onSelectMany, onAddNew }) {
  const sellerCategories = Array.from(new Set((shopCategories || []).map(normalizeCategoryName).filter((c) => SHOP_CATS.includes(c))));
  const [rows, setRows] = useState([]);
  const [selectedIds, setSelectedIds] = useState([]);
  const [category, setCategory] = useState('all');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const data = await api('/rest/v1/master_products?select=id,name,category,image_url,brand_name&order=name.asc');
        if (live) setRows(Array.isArray(data) ? data : []);
      } catch (e) { if (live) setError(errMsg(e)); }
      finally { if (live) setLoading(false); }
    })();
    return () => { live = false; };
  }, []);
  const existing = new Set((products || []).map((p) => String(p.name || '').trim().toLocaleLowerCase()));
  const available = rows.filter((x) => sellerCategories.includes(normalizeCategoryName(x.category)) && !existing.has(String(x.name || '').trim().toLocaleLowerCase()) &&
    (category === 'all' || normalizeCategoryName(x.category) === category) && (!query || matchText((x.name || '') + ' ' + (x.category || ''), query)));
  const categories = sellerCategories.filter((c) => rows.some((x) => normalizeCategoryName(x.category) === c));
  return (
    <Sheet onClose={onClose}>
      <View style={s.rowB}><Text style={s.h}>Choose a Product</Text><TouchableOpacity onPress={onClose}><Text style={{ color: MUTE }}>Close</Text></TouchableOpacity></View>
      <Text style={[s.sub, { marginTop: 4, marginBottom: 10 }]}>Admin catalogue products. Products already added to your shop are hidden.</Text>
      <Btn kind="o" t="+ Add New Product (not in catalogue)" onPress={onAddNew} style={{ marginBottom: 10 }} />
      <Field label="Search products" value={query} onChangeText={setQuery} placeholder="Search product name..." />
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 8 }}>
        <Chip t="All" on={category === 'all'} color={PURPLE} onPress={() => setCategory('all')} />
        {categories.map((c) => <Chip key={c} t={c} on={category === c} color={PURPLE} onPress={() => setCategory(c)} />)}
      </ScrollView>
      {loading && <Text style={s.sub}>Loading products...</Text>}
      {!!error && <Text style={{ color: RED, fontSize: 12 }}>{error}</Text>}
      {!loading && !error && available.length === 0 && <Text style={s.empty}>No new products available in this category.</Text>}
      <ScrollView keyboardShouldPersistTaps="handled" style={{ maxHeight: 410 }}>
        {available.map((item) => {
          const selected = selectedIds.includes(String(item.id));
          return <TouchableOpacity key={item.id} onPress={() => setSelectedIds(old => selected ? old.filter(id => id !== String(item.id)) : [...old, String(item.id)])}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: LINE }}>
            <Photo url={item.image_url} name={item.name} size={48} />
            <View style={{ flex: 1 }}><RNText style={{ color: INK, fontWeight: '700' }}>{item.name}</RNText><RNText style={s.sub}>{item.category}{item.brand_name ? ' · Brand: ' + item.brand_name : ''}</RNText></View>
            <View style={{ width: 23, height: 23, borderRadius: 12, borderWidth: 2, borderColor: selected ? GREEN : MUTE, backgroundColor: selected ? GREEN : 'transparent', alignItems: 'center', justifyContent: 'center' }}>
              {selected && <RNText style={{ color: '#062b2b', fontSize: 14, fontWeight: '900' }}>✓</RNText>}
            </View>
          </TouchableOpacity>;
        })}
      </ScrollView>
      <View style={{ marginTop: 10, gap: 8 }}>
        <Text style={{ color: GREEN, fontWeight: '800' }}>{selectedIds.length} products selected</Text>
        <Btn t={'Continue with ' + selectedIds.length + ' products'} disabled={!selectedIds.length} onPress={() => onSelectMany(available.filter(item => selectedIds.includes(String(item.id))))} />
      </View>
    </Sheet>
  );
}

// ---------- Seller: bulk product entry (one vertical form for many products) ----------
function BulkProductForm({ shop, items, onClose, onDone }) {
  const categories = Array.from(new Set(shopCats(shop).map(normalizeCategoryName).filter(c => SHOP_CATS.includes(c))));
  const [shopCategoryRows, setShopCategoryRows] = useState([]);
  const [productCategoryRows, setProductCategoryRows] = useState([]);
  const [rows, setRows] = useState(() => (items || []).map(item => ({
    ...item, shop_category_id: '', product_category_id: '', category: categories.includes(normalizeCategoryName(item.category)) ? normalizeCategoryName(item.category) : (categories[0] || ''),
    unit: (unitsForCategory(categories.includes(normalizeCategoryName(item.category)) ? normalizeCategoryName(item.category) : (categories[0] || ''))[0] || 'piece'), price: '', online_qty: '0', shop_qty: '0', useVariants: false,
    variants: [{ variant_label: '', price: '', online_qty: '0', shop_qty: '0', unit: 'kg' }],
  })));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [completedIds, setCompletedIds] = useState([]);
  const [photoBusyId, setPhotoBusyId] = useState('');
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const [links, cats] = await Promise.all([
          api('/rest/v1/shop_shop_categories?select=shop_category_id,shop_categories(id,name,is_active)&shop_id=eq.' + encodeURIComponent(shop.id)),
          api('/rest/v1/product_categories?select=id,name,shop_category_id,is_active&is_active=eq.true&order=sort_order.asc,name.asc')
        ]);
        if (!live) return;
        const activeLinks = (Array.isArray(links) ? links : []).map(x => x.shop_categories).filter(x => x && x.is_active !== false);
        setShopCategoryRows(activeLinks); setProductCategoryRows(Array.isArray(cats) ? cats : []);
        setRows(old => old.map(x => {
          const parent = activeLinks.find(y => normalizeCategoryName(y.name) === normalizeCategoryName(x.category));
          return { ...x, shop_category_id: parent?.id || '', product_category_id: '' };
        }));
      } catch (e) { setMsg('Categories load nahi hui: ' + errMsg(e)); }
    })();
    return () => { live = false; };
  }, [shop.id]);
  const update = (id, patch) => setRows(old => old.map(x => String(x.id) === String(id) ? { ...x, ...patch } : x));
  const pickBulkPhoto = async (id) => {
    setPhotoBusyId(String(id)); setMsg('');
    try { const photo = await pickProductPhoto(); if (photo) update(id, { image_url: photo }); }
    catch (e) { setMsg((e && e.message) || 'Product photo upload nahi ho payi.'); }
    finally { setPhotoBusyId(''); }
  };
  const updateVariant = (id, index, patch) => setRows(old => old.map(x => String(x.id) === String(id) ? {
    ...x, variants: x.variants.map((v, i) => i === index ? { ...v, ...patch } : v)
  } : x));
  const saveAll = async () => {
    if (busy) return;
    for (const x of rows) {
      if (!String(x.image_url || '').trim()) { setMsg(x.name + ': product photo select karo. Har product ke saath image zaroori hai.'); return; }
      if (!x.name || !(Number(x.price) > 0 && Number.isFinite(Number(x.price))) && !x.useVariants) { setMsg('Har product ka valid price enter karo.'); return; }
      if (!categories.includes(normalizeCategoryName(x.category)) || !x.shop_category_id || !x.product_category_id || !productCategoryRows.some(pc => String(pc.id) === String(x.product_category_id) && String(pc.shop_category_id) === String(x.shop_category_id))) { setMsg(x.name + ': Shop Category aur uske andar Product Category select karo.'); return; }
      if (!x.useVariants && (!Number.isFinite(Number(x.online_qty)) || Number(x.online_qty) < 0 || !Number.isFinite(Number(x.shop_qty)) || Number(x.shop_qty) < 0)) { setMsg('Stock zero ya usse zyada hona chahiye.'); return; }
      if (x.useVariants && (!x.variants.length || x.variants.some(v => !String(v.variant_label || '').trim() || !(Number(v.price) > 0) || !Number.isFinite(Number(v.online_qty)) || Number(v.online_qty) < 0 || !Number.isFinite(Number(v.shop_qty)) || Number(v.shop_qty) < 0))) { setMsg(x.name + ': har variant ka name, price aur stock sahi bharo.'); return; }
    }
    setBusy(true); setMsg('');
    let savedCount = 0;
    const pendingRows = rows.filter(x => !completedIds.includes(String(x.id)));
    try {
      for (const x of pendingRows) {
        const firstPrice = x.useVariants ? Number(x.variants[0].price) : Number(x.price);
        const product = {
          name: String(x.name).trim(), brand_name: x.brand_name || null, category: normalizeCategoryName(x.category), shop_category_id: x.shop_category_id, product_category_id: x.product_category_id,
          unit: x.unit || 'piece', price: firstPrice, original_price: null, discount_percent: 0,
          offer_expires_at: null, description: null, image_url: x.image_url || null, low_alert: 5, active: true,
          online_qty: x.useVariants ? 0 : Number(x.online_qty), shop_qty: x.useVariants ? 0 : Number(x.shop_qty),
        };
        const saved = await rpc('seller_save_product', { p_shop_id: shop.id, p_product_id: null, p_product: product });
        if (x.useVariants) {
          const savedRow = Array.isArray(saved) ? saved[0] : (saved && saved.product ? saved.product : saved);
          const productId = savedRow && (savedRow.id || savedRow.product_id);
          if (!productId) throw new Error('Product saved, but its ID was not returned for variants: ' + x.name);
          const payload = x.variants.map(v => ({ id: null, variant_label: String(v.variant_label).trim(), attributes: {}, unit: v.unit || x.unit || 'piece', price: Number(v.price), original_price: null, online_qty: Number(v.online_qty), shop_qty: Number(v.shop_qty), active: true }));
          await rpc('seller_save_product_variants', { p_shop_id: shop.id, p_product_id: productId, p_variants: payload });
        }
        savedCount += 1;
        setCompletedIds(old => old.includes(String(x.id)) ? old : [...old, String(x.id)]);
      }
      onDone('✅ ' + (completedIds.length + savedCount) + ' products added successfully');
    } catch (e) {
      setMsg(savedCount ? (savedCount + ' products saved. Remaining products were not saved: ' + errMsg(e)) : errMsg(e));
    } finally { setBusy(false); }
  };
  return (
    <View style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, backgroundColor: BG, zIndex: 50 }}>
      <View style={[s.head, { borderRadius: 0 }]}>
        <View style={s.rowB}><Text style={s.headT}>Add Multiple Products</Text><TouchableOpacity onPress={onClose}><Text style={{ color: '#fff', fontWeight: '800' }}>Close</Text></TouchableOpacity></View>
        <Text style={[s.sub, { color: '#d2e4f5' }]}>{rows.length} selected · Fill details product by product</Text>
      </View>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 24 }}>
        {rows.map((x, index) => <View key={x.id} style={[s.card, { marginTop: 12, opacity: completedIds.includes(String(x.id)) ? 0.55 : 1 }]}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <PhotoPicker url={x.image_url} name={x.name} size={68} onPick={() => pickBulkPhoto(x.id)} busy={photoBusyId === String(x.id)} label={x.image_url ? "Change photo" : "Select photo"} onRemove={() => update(x.id, { image_url: "" })} />
            <View style={{ flex: 1 }}><VoiceProductNameField label={'Product ' + (index + 1) + ' name'} value={x.name} onChange={value => update(x.id, { name: value })} /><Text style={s.sub}>{x.brand_name || 'Product'} · {x.category}</Text>{completedIds.includes(String(x.id)) && <Text style={{ color: GREEN, fontWeight: '800', fontSize: 11 }}>✓ Saved</Text>}</View>
          </View>
          <Text style={[s.label, { marginTop: 12 }]}>Shop Category</Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>{shopCategoryRows.map(cat => <Chip key={cat.id} t={cat.name} on={String(x.shop_category_id) === String(cat.id)} color={PURPLE} onPress={() => update(x.id, { category: normalizeCategoryName(cat.name), shop_category_id: cat.id, product_category_id: '', unit: unitsForCategory(cat.name)[0] || x.unit })} />)}</View>
          <Text style={s.label}>Product Category</Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>{productCategoryRows.filter(pc => String(pc.shop_category_id) === String(x.shop_category_id)).map(pc => <Chip key={pc.id} t={pc.name} on={String(x.product_category_id) === String(pc.id)} color={TEAL} onPress={() => update(x.id, { product_category_id: pc.id })} />)}</View>
          <Text style={s.label}>Unit</Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>{unitsForCategory(x.category).map(unit => <Chip key={unit} t={unit} on={x.unit === unit} onPress={() => update(x.id, { unit })} />)}</View>
          <View style={[s.rowB, { marginTop: 8 }]}><Text style={{ color: INK, fontWeight: '800' }}>Has variants?</Text><Switch value={x.useVariants} onValueChange={value => update(x.id, { useVariants: value })} trackColor={{ false: '#52647c', true: TEAL }} /></View>
          {!x.useVariants ? <>
            <Field label="Price (₹)" value={x.price} onChangeText={v => update(x.id, { price: v })} keyboardType="decimal-pad" />
            <Field label="Online stock" value={x.online_qty} onChangeText={v => update(x.id, { online_qty: v })} keyboardType="decimal-pad" />
            <Field label="Shop stock" value={x.shop_qty} onChangeText={v => update(x.id, { shop_qty: v })} keyboardType="decimal-pad" />
          </> : <>
            {x.variants.map((v, vi) => <View key={vi} style={{ borderTopWidth: 1, borderTopColor: LINE, paddingTop: 9, marginTop: 8 }}>
              <View style={s.rowB}><Text style={{ color: INK, fontWeight: '800' }}>Variant {vi + 1}</Text><TouchableOpacity onPress={() => update(x.id, { variants: x.variants.filter((_, i) => i !== vi) })}><Text style={{ color: RED }}>Remove</Text></TouchableOpacity></View>
              <Field label="Variant name" value={v.variant_label} onChangeText={value => updateVariant(x.id, vi, { variant_label: value })} placeholder="e.g. 1 kg / Large / Red" />
              <View style={{ flexDirection: 'row', gap: 8 }}><View style={{ flex: 1 }}><Field label="Price (₹)" value={v.price} onChangeText={value => updateVariant(x.id, vi, { price: value })} keyboardType="decimal-pad" /></View><View style={{ flex: 1 }}><Field label="Online stock" value={v.online_qty} onChangeText={value => updateVariant(x.id, vi, { online_qty: value })} keyboardType="decimal-pad" /></View></View>
              <View style={{ flexDirection: 'row', gap: 8 }}><View style={{ flex: 1 }}><Field label="Shop stock" value={v.shop_qty} onChangeText={value => updateVariant(x.id, vi, { shop_qty: value })} keyboardType="decimal-pad" /></View><View style={{ flex: 1 }}><Field label="Unit" value={v.unit} onChangeText={value => updateVariant(x.id, vi, { unit: value })} /></View></View>
            </View>)}
            <Btn small kind="o" t="+ Add variant" onPress={() => update(x.id, { variants: [...x.variants, { variant_label: '', price: '', online_qty: '0', shop_qty: '0', unit: x.unit }] })} />
          </>}
        </View>)}
        <View style={{ paddingHorizontal: 14 }}><Msg t={msg} /><Btn t={busy ? 'Saving products...' : 'Save Remaining ' + (rows.length - completedIds.length) + ' Products'} disabled={busy || completedIds.length === rows.length} onPress={saveAll} style={{ minHeight: 52, marginTop: 8 }} /></View>
      </ScrollView>
    </View>
  );
}

// ---------- Seller: products table ----------
function SellerProducts({ shop, setShop, products, reloadP, productsLoading, addOpen, setAddOpen, perr, canManage, onRequireSubscription }) {
  const [q, setQ] = useState('');
  const [fl, setFl] = useState('all');
  const [catFilter, setCatFilter] = useState('all');
  const [productCatFilter, setProductCatFilter] = useState('all');
  const [productCategoryRows, setProductCategoryRows] = useState([]);
  const [shopCategoryRows, setShopCategoryRows] = useState([]);
  const [showF, setShowF] = useState(false);
  const [edit, setEdit] = useState(null);
  const [selectedMaster, setSelectedMaster] = useState(null);
  const [bulkMasters, setBulkMasters] = useState(null);
  const [msg, setMsg] = useState('');
  const [visibleCount, setVisibleCount] = useState(20);
  const [variantStock, setVariantStock] = useState({});
  const sellerCategories = Array.from(new Set(shopCats(shop).map(normalizeCategoryName).filter((c) => SHOP_CATS.includes(c))));
  useEffect(() => { if (catFilter !== 'all' && !sellerCategories.includes(catFilter)) setCatFilter('all'); }, [shop.category, SHOP_CATS.join('|')]);
  useEffect(() => {
    let live = true;
    api('/rest/v1/shop_categories?select=id,name,is_active&is_active=eq.true&order=sort_order.asc,name.asc')
      .then(rows => { if (live) setShopCategoryRows(Array.isArray(rows) ? rows : []); })
      .catch(() => { if (live) setShopCategoryRows([]); });
    api('/rest/v1/product_categories?select=id,name,shop_category_id&is_active=eq.true&order=sort_order.asc,name.asc')
      .then(rows => { if (live) setProductCategoryRows(Array.isArray(rows) ? rows : []); })
      .catch(() => { if (live) setProductCategoryRows([]); });
    return () => { live = false; };
  }, []);
  useEffect(() => { setVisibleCount(20); }, [q, fl, catFilter, productCatFilter]);
  useEffect(() => {
    let live = true;
    const ids = (products || []).map(p => p.id).filter(Boolean);
    if (!ids.length) { setVariantStock({}); return undefined; }
    api('/rest/v1/product_variants?product_id=in.(' + ids.join(',') + ')&active=eq.true&select=product_id,online_qty,shop_qty')
      .then(rows => {
        if (!live) return;
        const totals = {};
        (rows || []).forEach(v => { const k = String(v.product_id); totals[k] = (totals[k] || 0) + Number(v.online_qty || 0); });
        setVariantStock(totals);
      }).catch(() => { if (live) setVariantStock({}); });
    return () => { live = false; };
  }, [products]);
  const stockOf = (p) => Object.prototype.hasOwnProperty.call(variantStock, String(p.id)) ? Number(variantStock[String(p.id)]) : Number(p.online_qty);
  const hasVariants = (p) => Object.prototype.hasOwnProperty.call(variantStock, String(p.id));
  const stat = (p) => { if (p.active === false) return 'inactive'; const n = stockOf(p); return n <= 0 ? 'out' : n <= Number(p.low_alert || 5) ? 'low' : 'in'; };
  // Products are scoped to this seller's shop. Only show Admin-defined Product Categories
  // that are actually used by this shop's products, and respect the selected Shop Category.
  const visibleProducts = products;
  const availableProductCategoryRows = productCategoryRows.filter(row =>
    (catFilter === 'all' || String(row.shop_category_id) === String(shopCategoryRows.find(sc => normalizeCategoryName(sc.name) === catFilter)?.id || '')) &&
    visibleProducts.some(p => String(p.product_category_id || '') === String(row.id) &&
      String(p.shop_category_id || '') === String(row.shop_category_id))
  );
  const list = visibleProducts.filter((p) => (!q || matchText((p.name || '') + ' ' + (p.category || '') + ' ' + (productCategoryRows.find(x => String(x.id) === String(p.product_category_id))?.name || ''), q)) &&
    (catFilter === 'all' || (p.shop_category_id ? normalizeCategoryName(shopCategoryRows.find(x => String(x.id) === String(p.shop_category_id))?.name || '') === catFilter : normalizeCategoryName(p.category) === catFilter)) &&
    (productCatFilter === 'all' || String(p.product_category_id || '') === String(productCatFilter)) && (fl === 'all' || stat(p) === fl));
  const setActive = async (p, on) => {
    try {
      await rpc('seller_set_product_active', { p_shop_id: shop.id, p_product_id: p.id, p_active: on });
      setMsg('✅ Saved'); reloadP();
    } catch (e) { setMsg(errMsg(e)); }
  };
  const plus10 = async (p) => { const m = await bumpStock(shop, p, reloadP); setMsg(m || '✅ Saved'); };
  const menu = (p) => Alert.alert(p.name, '', [
    ...(!hasVariants(p) ? [{ text: trs('+10 online'), onPress: () => plus10(p) }] : []),
    p.active === false
      ? { text: trs('Activate'), onPress: () => setActive(p, true) }
      : { text: trs('Deactivate'), style: 'destructive', onPress: () => Alert.alert(trs('Deactivate'), p.name, [
        { text: trs('No'), style: 'cancel' },
        { text: trs('Yes'), onPress: () => setActive(p, false) },
      ]) },
    { text: trs('Close'), style: 'cancel' },
  ]);
  const done = (m) => { setEdit(null); setSelectedMaster(null); setAddOpen(false); setMsg(m); reloadP(); };

  return (
    <View style={{ flex: 1 }}>
      <ScrollView keyboardShouldPersistTaps="handled" style={{ backgroundColor: BG }}>
        <Head
          title="All Products"
          color={PURPLE}
          sub={visibleProducts.length + ' products in total'}
          right={<Btn small kind="w" t="+ Add Products" onPress={() => { if (!canManage) { onRequireSubscription(); return; } setEdit(null); setSelectedMaster(null); setBulkMasters(null); setAddOpen(true); }} />}
        />
        <Msg t={msg} ok={msg.startsWith('✅')} />
        <Msg t={perr} />
        <View style={s.card}>
          <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
            <TextInput
              style={[s.input, { flex: 1, marginBottom: 0 }]}
              placeholder="Search products..."
              placeholderTextColor="#9aa3b2"
              value={q}
              onChangeText={setQ}
            />
            <Btn small kind="o" t="Filter" onPress={() => setShowF(!showF)} />
          </View>
          {showF && (
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginTop: 10 }}>
              {[['all', 'All'], ['in', 'In stock'], ['low', 'Low stock'], ['out', 'Out of stock'], ['inactive', 'Inactive']].map(([k, t]) => (
                <Chip key={k} t={t} on={fl === k} onPress={() => setFl(k)} color={PURPLE} />
              ))}
            </View>
          )}
          <Text style={[s.label, { marginTop: 12 }]}>Filter by Shop Category</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <Chip t="All categories" on={catFilter === 'all'} color={PURPLE} onPress={() => { setCatFilter('all'); setProductCatFilter('all'); }} />
            {sellerCategories.map((c) => (
              <Chip key={c} t={c} on={catFilter === c} color={PURPLE} onPress={() => { setCatFilter(c); setProductCatFilter('all'); }} />
            ))}
          </ScrollView>
          <Text style={[s.label, { marginTop: 10 }]}>Filter by Product Category</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <Chip t="All product categories" on={productCatFilter === 'all'} color={TEAL} onPress={() => setProductCatFilter('all')} />
            {availableProductCategoryRows.map(row => <Chip key={row.id} t={row.name} on={String(productCatFilter) === String(row.id)} color={TEAL} onPress={() => setProductCatFilter(row.id)} />)}
          </ScrollView>
        </View>

        <View style={s.card}>
          <View style={s.thead}>
            <Text style={[s.th, { flex: 2 }]}>Product</Text>
            <Text style={[s.th, { flex: 1.2 }]}>Stock</Text>
            <Text style={[s.th, { flex: 1 }]}>Price</Text>
            <Text style={[s.th, { flex: 1.1 }]}>Status</Text>
          </View>
          {productsLoading && products.length === 0 && [1, 2, 3, 4].map((n) => <View key={'sk' + n} style={[s.trow, { opacity: 0.55 }]}><View style={{ flex: 2, gap: 7 }}><View style={{ width: 46, height: 46, borderRadius: 12, backgroundColor: '#294768' }} /><View style={{ height: 9, width: '70%', borderRadius: 6, backgroundColor: '#294768' }} /><View style={{ height: 7, width: '45%', borderRadius: 6, backgroundColor: '#203e60' }} /></View><View style={{ flex: 1.2, height: 12, borderRadius: 6, backgroundColor: '#294768' }} /><View style={{ flex: 1, height: 12, borderRadius: 6, backgroundColor: '#294768' }} /><View style={{ flex: 1.1, height: 20, borderRadius: 8, backgroundColor: '#294768' }} /></View>)}
          {!productsLoading && list.length === 0 && <Text style={s.empty}>No products yet.</Text>}
          {list.slice(0, visibleCount).map((p) => {
            const st = stat(p);
            return (
              <TouchableOpacity key={p.id} style={[s.trow, st === 'inactive' && { opacity: 0.6 }]} onPress={() => setEdit(p)} onLongPress={() => menu(p)} activeOpacity={0.8}>
                <View style={{ flex: 2, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <Photo url={p.image_url} name={p.name} size={44} />
                  <View style={{ flex: 1 }}>
                    <RNText style={s.shopN} numberOfLines={1}>{p.name}</RNText>
                    <RNText style={s.sub} numberOfLines={1}>{SHOP_CATS.includes(p.category) ? p.category : ''}</RNText>
                  </View>
                </View>
                <View style={{ flex: 1.2 }}>
                  <RNText style={{ color: INK, fontWeight: '700' }}>{qtyLabel(stockOf(p), p.unit)}</RNText>
                  <Text style={s.sub}>{hasVariants(p) ? 'Across variants' : 'Shop ' + qtyLabel(Number(p.shop_qty || 0), p.unit)}</Text>
                </View>
                <View style={{ flex: 1 }}>
                  <RNText style={s.price}>{money(p.price)}</RNText>
                  <RNText style={s.sub}>/{unitLabel(p.unit)}</RNText>
                </View>
                <View style={{ flex: 1.1, alignItems: 'flex-start' }}>
                  <Tag sm t={st === 'inactive' ? 'Inactive' : st === 'out' ? 'Out of stock' : st === 'low' ? 'Low stock' : 'In stock'}
                    kind={st === 'out' || st === 'inactive' ? 'r' : st === 'low' ? 'y' : 'g'} />
                  <View style={{ flexDirection: 'row', gap: 12, marginTop: 6 }}>
                    <TouchableOpacity onPress={() => setEdit(p)}><Text style={s.link}>Edit</Text></TouchableOpacity>
                    <TouchableOpacity onPress={() => menu(p)}><RNText style={{ color: MUTE, fontSize: 18 }}>⋯</RNText></TouchableOpacity>
                  </View>
                </View>
              </TouchableOpacity>
            );
          })}
          {list.length > visibleCount && <Btn kind="o" t={'Load more (' + (list.length - visibleCount) + ' remaining)'} onPress={() => setVisibleCount((n) => n + 20)} />}
        </View>
        <View style={{ height: 30 }} />
      </ScrollView>
      {addOpen && <MasterProductPicker products={products} shopCategories={sellerCategories} onClose={() => setAddOpen(false)}
        onSelectMany={(items) => { setBulkMasters(items); setAddOpen(false); }}
        onAddNew={() => { setSelectedMaster({ manual: true }); setAddOpen(false); }} />}
      {!!bulkMasters && (
        <BulkProductForm shop={shop} items={bulkMasters} onClose={() => setBulkMasters(null)}
          onDone={(message) => { setBulkMasters(null); setMsg(message); reloadP(); }} />
      )}
      {(selectedMaster || edit) && (
        <ProductForm shop={shop} setShop={setShop} product={edit} masterProduct={selectedMaster}
          onClose={() => { setEdit(null); setSelectedMaster(null); setAddOpen(false); }} onDone={done} />
      )}
    </View>
  );
            }
// ---------- Seller: Payment Account sheet (UPI ID + QR code) ----------
function PaymentSheet({ shop, initial, onClose, onSaved }) {
  const startQr = initial && initial.qr_url ? String(initial.qr_url) : '';
  const [upi, setUpi] = useState(initial && initial.upi_id ? String(initial.upi_id) : '');
  const [qrData, setQrData] = useState(startQr.indexOf('data:') === 0 ? startQr : '');
  const [qrLink, setQrLink] = useState(startQr && startQr.indexOf('data:') !== 0 ? startQr : '');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const preview = qrData || qrLink.trim();
  const upload = async () => {
    setMsg('');
    try {
      const d = await pickQrImage();
      if (d) { setQrData(d); setQrLink(''); }
    } catch (e) { setMsg(e.message || 'Could not open the gallery'); }
  };
  const save = async () => {
    if (busy) return;
    const u = upi.trim();
    const link = qrLink.trim();
    const qr = qrData || link;
    if (!u && !qr) { setMsg('Enter your UPI ID or upload your QR code'); return; }
    if (u && !UPI_RE.test(u)) { setMsg('Enter a valid UPI ID, for example name@upi'); return; }
    if (!qrData && link && !/^https?:\/\//i.test(link)) { setMsg('QR photo link must start with http:// or https://'); return; }
    setBusy(true); setMsg('');
    try {
      await rpc('update_my_payment', { p_shop_id: shop.id, p_upi_id: u || null, p_qr_url: qr || null });
      onSaved({ upi_id: u || null, qr_url: qr || null });
    } catch (e) { setMsg(errMsg(e)); }
    setBusy(false);
  };
  return (
    <Sheet onClose={onClose}>
      <View style={s.rowB}>
        <Text style={s.h}>Payment Account</Text>
        <TouchableOpacity onPress={onClose}>
          <Text style={{ color: MUTE }}>Close</Text>
        </TouchableOpacity>
      </View>
      <ScrollView keyboardShouldPersistTaps="handled" style={{ maxHeight: 480 }}>
        <Text style={[s.sub, { marginBottom: 10 }]}>Customers who choose UPI will see this QR code and UPI ID, pay you directly and send you the UTR number.</Text>
        <Field label="UPI ID" value={upi} onChangeText={setUpi} placeholder="yourname@upi" keyboardType="email-address" />
        <Text style={s.label}>QR code</Text>
        <View style={{ alignItems: 'center', marginBottom: 10 }}>
          {preview ? <QrImage url={preview} size={190} /> : (
            <View style={{ width: 190, height: 190, borderRadius: 14, backgroundColor: '#eef3ff',
              alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: LINE }}>
              <RNText style={{ fontSize: 40 }}>🔳</RNText>
              <Text style={[s.sub, { marginTop: 6 }]}>No QR code added</Text>
            </View>
          )}
        </View>
        <View style={{ flexDirection: 'row', gap: 8, marginBottom: 10 }}>
          <Btn kind="o" t={preview ? 'Change QR image' : 'Upload QR image'} style={{ flex: 1 }} onPress={upload} />
          {!!preview && <Btn kind="r" t="Remove" onPress={() => { setQrData(''); setQrLink(''); }} />}
        </View>
        {!qrData && (
          <Field label="Or paste QR photo link (optional)" value={qrLink} onChangeText={setQrLink} placeholder="https://..." />
        )}
      </ScrollView>
      <Msg t={msg} />
      <View style={{ height: 8 }} />
      <Btn t={busy ? 'Please wait...' : 'Save'} onPress={save} disabled={busy} style={{ minHeight: 50 }} />
    </Sheet>
  );
}

// ======================================================================
// SELLER: More-tab sub pages (all real pages, each with its own colour)
// ======================================================================
function SubHead({ title, sub, color, onBack, right }) {
  return <Head title={title} sub={sub} color={color} onBack={onBack} right={right} />;
}

// ---- Manage Your Shop: photo, details, categories ----
function SellerManage({ shop, setShop, onBack }) {
  const [busy, setBusy] = useState(false);
  const [cbusy, setCbusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [showAddCategory, setShowAddCategory] = useState(false);
  const [cats, setCats] = useState(shopCats(shop).filter((c) => SHOP_CATS.includes(c)));
  useEffect(() => { setCats(shopCats(shop).filter((c) => SHOP_CATS.includes(c))); }, [shop.category, SHOP_CATS.join('|')]);
  const changePhoto = async () => {
    setMsg(''); setBusy(true);
    try {
      const d = await pickShopPhoto();
      if (d) {
        const oldPhoto = shop.photo_url;
        await newRpc('update_my_shop_photo', { p_shop_id: shop.id, p_photo_url: d });
        setShop({ ...shop, photo_url: d }); setMsg('✅ Shop photo saved');
        if (oldPhoto && oldPhoto !== d) { try { await deleteNearKartImage(oldPhoto); } catch (cleanupError) { setMsg('✅ Photo updated. Old photo cleanup pending.'); } }
      }
    } catch (e) { setMsg(errMsg(e)); }
    setBusy(false);
  };
  const removePhoto = async () => {
    setMsg(''); setBusy(true);
    try {
      const oldPhoto = shop.photo_url;
      await newRpc('update_my_shop_photo', { p_shop_id: shop.id, p_photo_url: null });
      setShop({ ...shop, photo_url: null }); setMsg('✅ Shop photo removed');
      if (oldPhoto) { try { await deleteNearKartImage(oldPhoto); } catch (cleanupError) { setMsg('✅ Photo unlinked. Storage cleanup pending.'); } }
    } catch (e) { setMsg(errMsg(e)); }
    setBusy(false);
  };
  const toggle = (c) => {
    const has = cats.includes(c);
    if (has && cats.length === 1) return;
    setCats(has ? cats.filter((x) => x !== c) : [...cats, c]);
  };
  const saveCats = async () => {
    if (!cats.length) { setMsg('Select at least one category for your shop.'); return; }
    setCbusy(true); setMsg('');
    try {
      const v = cats.join(',');
      await newRpc('update_my_shop_categories', { p_shop_id: shop.id, p_category: v });
      setShop({ ...shop, category: v }); setMsg('✅ Categories saved');
    } catch (e) { setMsg(errMsg(e)); }
    setCbusy(false);
  };
  const row = (k, v) => (
    <View style={[s.rowB, { paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: LINE }]}>
      <Text style={s.sub}>{k}</Text>
      <RNText style={{ color: INK, fontWeight: '700', flexShrink: 1, textAlign: 'right' }}>{v || '—'}</RNText>
    </View>
  );
  return (
    <ScrollView keyboardShouldPersistTaps="handled" style={{ backgroundColor: BG }}>
      <SubHead title="Manage Your Shop" sub="Photo, details and categories" color={BLUE} onBack={onBack} />
      <Msg t={msg} ok={msg.startsWith('✅')} />
      <View style={s.card}>
        <Text style={s.h}>📷 Shop profile photo</Text>
        <PhotoPicker url={shop.photo_url} name={shop.name} size={100} round onPick={changePhoto} busy={busy}
          label="Upload shop photo" onRemove={removePhoto} />
        <Text style={s.sub}>This photo is shown to every buyer on your shop card and shop page.</Text>
      </View>
      <View style={s.card}>
        <Text style={s.h}>🏪 Shop details</Text>
        {row('Shop name', shop.name)}
        {row('Owner', shop.owner_name)}
        {row('Phone', shop.phone)}
        {row('Area', shop.area)}
        {row('Status', shop.is_open ? 'Open' : 'Closed')}
      </View>
      <View style={s.card}>
        <Text style={s.h}>🗂️ Categories you sell</Text>
        <Text style={[s.sub, { marginBottom: 12 }]}>Only the categories selected here will be available when you add a product. Buyers will find your shop under each selected category.</Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {cats.map((c) => (
            <TouchableOpacity key={c} onPress={() => toggle(c)} activeOpacity={0.8}
              style={[s.chip, s.chipOn, { backgroundColor: PURPLE, borderColor: PURPLE, flexDirection: 'row', alignItems: 'center' }]}>
              <Ionicons name={categoryIconName(c)} size={16} color="#fff" style={{ marginRight: 6 }} />
              <RNText style={{ color: '#fff', fontWeight: '700', fontSize: 13 }}>{c}</RNText>
              <Ionicons name="close-circle" size={15} color="#fff" style={{ marginLeft: 6 }} />
            </TouchableOpacity>
          ))}
          <TouchableOpacity onPress={() => setShowAddCategory(true)} activeOpacity={0.85}
            style={[s.chip, { borderColor: BLUE, backgroundColor: 'rgba(32,197,223,0.10)', flexDirection: 'row', alignItems: 'center' }]}>
            <Ionicons name="add-circle-outline" size={17} color={BLUE} style={{ marginRight: 6 }} />
            <RNText style={{ color: BLUE, fontWeight: '800', fontSize: 13 }}>Add Category</RNText>
          </TouchableOpacity>
        </View>
        <Btn t={cbusy ? 'Please wait...' : 'Save'} onPress={saveCats} disabled={cbusy} style={{ marginTop: 14 }} />
      </View>
      <Modal visible={showAddCategory} transparent animationType="fade" onRequestClose={() => setShowAddCategory(false)}>
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.72)', justifyContent: 'center', padding: 22 }}>
          <View style={{ backgroundColor: SURFACE, borderColor: LINE, borderWidth: 1, borderRadius: 20, padding: 16, maxHeight: '75%' }}>
            <View style={s.rowB}>
              <Text style={s.h}>Add shop categories</Text>
              <TouchableOpacity onPress={() => setShowAddCategory(false)}><RNText style={{ color: MUTE, fontWeight: '700' }}>Close</RNText></TouchableOpacity>
            </View>
            <Text style={[s.sub, { marginBottom: 12 }]}>Choose from the active NearKart category list.</Text>
            <ScrollView keyboardShouldPersistTaps="handled">
              {SHOP_CATS.filter((c) => !cats.includes(c)).map((c) => (
                <TouchableOpacity key={c} onPress={() => setCats((prev) => prev.includes(c) ? prev : [...prev, c])}
                  style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: LINE }}>
                  <Ionicons name={categoryIconName(c)} size={19} color={BLUE} style={{ width: 30 }} />
                  <RNText style={{ color: INK, fontWeight: '700', flex: 1 }}>{c}</RNText>
                  <Ionicons name="add-circle-outline" size={21} color={BLUE} />
                </TouchableOpacity>
              ))}
              {SHOP_CATS.every((c) => cats.includes(c)) && <Text style={s.empty}>All available categories are already selected.</Text>}
            </ScrollView>
            <Btn t="Done" onPress={() => setShowAddCategory(false)} style={{ marginTop: 12 }} />
          </View>
        </View>
      </Modal>
      <View style={{ height: 30 }} />
    </ScrollView>
  );
}

// ---- Business Hours (opening hours are kept on this phone, open/closed switch is live) ----
function SellerHours({ shop, setShop, onBack }) {
  const key = 'hours_' + shop.id;
  const [h, setH] = useState({ open: '09:00 AM', close: '09:00 PM', off: [] });
  const [msg, setMsg] = useState('');
  useEffect(() => { store.get(key).then((v) => { if (v) { try { setH(JSON.parse(v)); } catch (e) {} } }); }, [key]);
  const toggleDay = (d) => setH({ ...h, off: h.off.includes(d) ? h.off.filter((x) => x !== d) : [...h.off, d] });
  const save = async () => { await store.set(key, JSON.stringify(h)); setMsg('✅ Saved'); };
  const flip = async () => {
    try { await patchShop(shop, setShop, { is_open: !shop.is_open }); setMsg('✅ Saved'); } catch (e) { setMsg(errMsg(e)); }
  };
  return (
    <ScrollView keyboardShouldPersistTaps="handled" style={{ backgroundColor: BG }}>
      <SubHead title="Business Hours" sub="Set open hours and holidays" color={AMBER} onBack={onBack} />
      <Msg t={msg} ok={msg.startsWith('✅')} />
      <View style={[s.card, { backgroundColor: SURFACE, borderColor: LINE, borderWidth: 1 }]}>
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
          <View style={{ flex: 1, minWidth: 150 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
              <Ionicons name={shop.is_open ? 'checkmark-circle' : 'close-circle'} size={19} color={shop.is_open ? GREEN : RED} />
              <Text style={s.h}>{shop.is_open ? 'Open' : 'Closed'}</Text>
            </View>
            <Text style={s.sub}>Customers can order only when the shop is open</Text>
          </View>
          <Btn small kind={shop.is_open ? 'r' : 'g'} t={shop.is_open ? 'Close shop' : 'Open shop'} onPress={flip}
            style={{ minWidth: 116, paddingHorizontal: 12, alignSelf: 'flex-start' }} />
        </View>
      </View>
      <View style={s.card}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 8 }}>
          <Ionicons name="time-outline" size={20} color={BLUE} />
          <Text style={[s.h, { marginBottom: 0 }]}>Daily timing</Text>
        </View>
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <View style={{ flex: 1 }}><Field label="Opens at" value={h.open} onChangeText={(v) => setH({ ...h, open: v })} /></View>
          <View style={{ flex: 1 }}><Field label="Closes at" value={h.close} onChangeText={(v) => setH({ ...h, close: v })} /></View>
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 8 }}>
          <Ionicons name="calendar-outline" size={19} color={BLUE} />
          <Text style={[s.label, { marginBottom: 0 }]}>Weekly holiday (tap the days your shop is closed)</Text>
        </View>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
          {DAYS.map((d) => <Chip key={d} t={d} on={h.off.includes(d)} color={RED} onPress={() => toggleDay(d)} />)}
        </View>
        <Btn t="Save" onPress={save} style={{ marginTop: 6 }} />
        <Text style={[s.sub, { marginTop: 8 }]}>Hours and holidays are saved on this phone. The Open / Closed switch above is live for buyers.</Text>
      </View>
      <View style={{ height: 30 }} />
    </ScrollView>
  );
}

// ---- Delivery and Pickup (kept on this phone) ----
function SellerDelivery({ shop, setShop, onBack }) {
  const [d, setD] = useState({
    delivery: shop.delivery_enabled !== false,
    radius: String(shop.delivery_radius_km || 5),
  });
  const [coords, setCoords] = useState(
    shop.latitude != null && shop.longitude != null
      ? { lat: Number(shop.latitude), lng: Number(shop.longitude) } : null
  );
  const [busy, setBusy] = useState(false);
  const [gpsBusy, setGpsBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const detectShop = async () => {
    setGpsBusy(true); setMsg('');
    try {
      const p = await detectArea();
      setCoords({ lat: p.lat, lng: p.lng, area: p.area });
      setMsg('GPS location captured. Stand at your shop when saving this location.');
    } catch (e) { setMsg(e.message || 'Could not get shop GPS location'); }
    finally { setGpsBusy(false); }
  };
  const save = async () => {
    if (busy) return;
    const radius = Number(d.radius);
    if (!Number.isFinite(radius) || radius < 0.5 || radius > 100) {
      setMsg('Delivery radius 0.5 km se 100 km ke beech hona chahiye.'); return;
    }
    if (d.delivery && (!coords || !Number.isFinite(coords.lat) || !Number.isFinite(coords.lng))) {
      setMsg('Home delivery enable karne ke liye pehle shop ka GPS location set karo.'); return;
    }
    setBusy(true); setMsg('');
    try {
      const r = await rpc('update_my_shop_delivery_settings', {
        p_shop_id: shop.id,
        p_delivery_enabled: !!d.delivery,
        p_delivery_radius_km: radius,
        p_latitude: coords ? coords.lat : null,
        p_longitude: coords ? coords.lng : null,
      });
      const x = Array.isArray(r) ? r[0] : r;
      const next = {
        ...shop,
        delivery_enabled: !!d.delivery,
        delivery_radius_km: radius,
        latitude: coords ? coords.lat : shop.latitude,
        longitude: coords ? coords.lng : shop.longitude,
      };
      setShop(next);
      setMsg('✅ Delivery settings saved to NearKart database.');
    } catch (e) { setMsg(errMsg(e)); }
    finally { setBusy(false); }
  };
  return (
    <ScrollView keyboardShouldPersistTaps="handled" style={{ backgroundColor: BG }}>
      <SubHead title="Delivery and Pickup" sub="Set your shop GPS location and delivery range" color={GREEN} onBack={onBack} />
      <Msg t={msg} ok={msg.indexOf('✅') === 0} />
      <View style={s.card}>
        <View style={s.rowB}>
          <View><Text style={s.shopN}>🛵 Home delivery</Text><Text style={s.sub}>Buyers within your radius can see your shop</Text></View>
          <Switch value={d.delivery} onValueChange={(v) => setD({ ...d, delivery: v })} trackColor={{ true: GREEN }} />
        </View>
        <Text style={[s.sub, { marginTop: 12 }]}>Pickup from shop remains available at checkout.</Text>
      </View>
      <View style={s.card}>
        <Text style={s.h}>📍 Shop GPS location</Text>
        <Text style={s.sub}>Shop par khade hokar GPS set karo. Buyer ka distance isi point se calculate hoga.</Text>
        <Btn kind="o" t={gpsBusy ? 'Getting GPS...' : coords ? '📍 Update shop GPS location' : '📍 Set shop GPS location'} onPress={detectShop} disabled={gpsBusy} />
        <Text style={[s.sub, { marginTop: 8 }]}>{coords ? 'Location saved in this form: ' + coords.lat.toFixed(5) + ', ' + coords.lng.toFixed(5) : 'Shop GPS location not set yet.'}</Text>
      </View>
      <View style={s.card}>
        <Text style={s.h}>📏 Delivery zone</Text>
        <Field label="Delivery radius (km)" value={d.radius} onChangeText={(v) => setD({ ...d, radius: v })} keyboardType="decimal-pad" />

        <Btn kind="g" t={busy ? 'Saving...' : 'Save delivery settings'} onPress={save} disabled={busy} />
        <Text style={[s.sub, { marginTop: 8 }]}>Delivery radius and GPS are stored in the NearKart database, not only on this phone. Area-wise delivery charges remain under Area Delivery Charges.</Text>
      </View>
      <View style={{ height: 30 }} />
    </ScrollView>
  );
}

// ---- Categories overview ----
function SellerCategories({ shop, products, onBack, onManage }) {
  const mine = shopCats(shop).filter((c) => SHOP_CATS.includes(c));
  const count = (c) => products.filter((p) => normalizeCategoryName(p.category) === c).length;
  return (
    <ScrollView style={{ backgroundColor: BG }}>
      <SubHead title="Categories" sub="Manage your product categories" color={PURPLE} onBack={onBack} />
      <View style={s.card}>
        <View style={s.rowB}><Text style={s.h}>Shop categories</Text><Btn small kind="o" t="Edit" onPress={onManage} /></View>
        <Text style={[s.sub, { marginBottom: 8 }]}>Buyers find your shop under these categories.</Text>
        {mine.map((c) => (
          <View key={c} style={[s.prow, { backgroundColor: catMeta(c).bg, borderRadius: 14, paddingHorizontal: 10, marginBottom: 8 }]}>
            <RNText style={{ fontSize: 26 }}>{catMeta(c).ic}</RNText>
            <View style={{ flex: 1 }}><Text style={s.shopN}>{c}</Text></View>
            <Tag t={count(c) + ' products'} kind="p" />
          </View>
        ))}
      </View>
      <View style={{ height: 30 }} />
    </ScrollView>
  );
}

// ---- Inventory ----
function SellerInventory({ shop, products, reloadP, onBack }) {
  const [msg, setMsg] = useState('');
  const act = products.filter((p) => p.active !== false);
  const out = act.filter((p) => Number(p.online_qty) <= 0);
  const low = act.filter((p) => Number(p.online_qty) > 0 && Number(p.online_qty) <= Number(p.low_alert || 5));
  const ok = act.length - out.length - low.length;
  const plus = async (p) => { const m = await bumpStock(shop, p, reloadP); setMsg(m || '✅ Saved'); };
  const need = [...out, ...low];
  return (
    <ScrollView style={{ backgroundColor: BG }}>
      <SubHead title="Inventory" sub="Track stock and manage inventory" color={TEAL} onBack={onBack} />
      <Msg t={msg} ok={msg.startsWith('✅')} />
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', padding: 14, paddingBottom: 4 }}>
        <StatTile ic="📦" v={act.length} label="Active products" bg="#e3ecff" />
        <StatTile ic="✅" v={ok} label="In stock" bg="#dcf5e1" />
        <StatTile ic="⚠️" v={low.length} label="Low stock" bg="#fff3c4" />
        <StatTile ic="⛔" v={out.length} label="Out of stock" bg="#fbe0db" />
      </View>
      <View style={s.card}>
        <Text style={s.h}>Needs restock</Text>
        {need.length === 0 && <Text style={s.sub}>All products have enough stock.</Text>}
        {need.map((p) => (
          <View key={p.id} style={s.prow}>
            <Photo url={p.image_url} name={p.name} size={44} />
            <View style={{ flex: 1 }}>
              <RNText style={s.shopN}>{p.name}</RNText>
              <Text style={s.sub}>{Number(p.online_qty) <= 0 ? 'Out of stock' : 'Only ' + qtyLabel(Number(p.online_qty), p.unit) + ' left'}</Text>
            </View>
            <Btn small t="+10" onPress={() => plus(p)} />
          </View>
        ))}
      </View>
      <View style={s.card}>
        <Text style={s.h}>All stock</Text>
        {act.map((p) => (
          <View key={p.id} style={[s.rowB, { paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: LINE }]}>
            <RNText style={[s.shopN, { flex: 1 }]} numberOfLines={1}>{p.name}</RNText>
            <RNText style={s.sub}>{'Online ' + qtyLabel(Number(p.online_qty), p.unit) + ' · Shop ' + qtyLabel(Number(p.shop_qty || 0), p.unit)}</RNText>
          </View>
        ))}
      </View>
      <View style={{ height: 30 }} />
    </ScrollView>
  );
}

// ---- Deals and Offers ----
function SellerDeals({ shop, setShop, onBack }) {
  const [offer, setOffer] = useState('');
  const [offerEndDate, setOfferEndDate] = useState('');
  const [offers, setOffers] = useState([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const SAMPLES = ['Weekend special: 20% OFF', 'Free delivery above ₹300', 'Buy 1 Get 1 on snacks', 'Fresh vegetables - 10% OFF'];
  const loadOffers = async () => {
    try {
      const rows = await api('/rest/v1/offers?select=id,title,description,discount_percent,end_at,is_active,approval_status,review_note&shop_id=eq.' + encodeURIComponent(shop.id) + '&order=created_at.desc&limit=30');
      setOffers(Array.isArray(rows) ? rows : []);
    } catch (e) { setMsg(errMsg(e)); }
  };
  useEffect(() => { loadOffers(); }, [shop.id]);
  const save = async () => {
    if (!offer.trim()) { setMsg('Offer title enter karo.'); return; }
    if (!offerEndDate || !/^\d{4}-\d{2}-\d{2}$/.test(offerEndDate)) { setMsg('Valid end date YYYY-MM-DD enter karo.'); return; }
    setBusy(true); setMsg('');
    try {
      await api('/rest/v1/offers', { method: 'POST', body: { shop_id: shop.id, title: offer.trim(), description: offer.trim(), end_at: new Date(offerEndDate + 'T23:59:59').toISOString(), is_active: true, approval_status: 'pending' }});
      setOffer(''); setOfferEndDate(''); await loadOffers();
      setMsg('✅ Offer submitted. Admin approval ke baad buyers ko dikhega.');
    } catch (e) { setMsg(errMsg(e)); } finally { setBusy(false); }
  };
  const deactivate = async (id) => {
    setBusy(true);
    try { await api('/rest/v1/offers?id=eq.' + encodeURIComponent(id) + '&shop_id=eq.' + encodeURIComponent(shop.id), { method: 'PATCH', body: { is_active: false }}); await loadOffers(); setMsg('Offer deactivated.'); }
    catch (e) { setMsg(errMsg(e)); } finally { setBusy(false); }
  };
  return (
    <ScrollView keyboardShouldPersistTaps="handled" style={{ backgroundColor: BG }}>
      <SubHead title="Deals and Offers" sub="Submit offers for Admin approval" color={PINK} onBack={onBack} />
      <Msg t={msg} ok={msg.startsWith('✅')} />
      <View style={s.card}>
        <Text style={s.h}>🎁 Submit new offer</Text>
        <Field label="Offer title" value={offer} onChangeText={setOffer} placeholder="Weekend special: 20% OFF" autoCapitalize="sentences" />
        <Field label="Offer End Date" value={offerEndDate} onChangeText={setOfferEndDate} placeholder="YYYY-MM-DD" />
        <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>{SAMPLES.map((x) => <Chip key={x} t={x} on={offer === x} color={PINK} onPress={() => setOffer(x)} />)}</View>
        <Btn t={busy ? 'Submitting…' : 'Submit for approval'} disabled={busy} onPress={save} style={{ marginTop: 6, backgroundColor: PINK }} />
      </View>
      <View style={s.card}>
        <Text style={s.h}>Your submitted offers</Text>
        {offers.length === 0 ? <Text style={s.sub}>No offers submitted yet.</Text> : offers.map((x) => (
          <View key={x.id} style={{ paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: LINE }}>
            <View style={s.rowB}><Text style={{ color: INK, fontWeight: '800', flex: 1 }}>{x.title}</Text><Text style={{ color: x.approval_status === 'approved' ? '#16834a' : x.approval_status === 'rejected' ? '#c33' : '#b7791f', fontWeight: '800', fontSize: 11 }}>{String(x.approval_status || 'pending').toUpperCase()}</Text></View>
            {!!x.review_note && <Text style={s.sub}>Admin: {x.review_note}</Text>}
            <Text style={s.sub}>Ends: {String(x.end_at || '').slice(0,10)}</Text>
            {x.is_active && <Btn kind="r" t="Deactivate" disabled={busy} onPress={() => deactivate(x.id)} style={{ marginTop: 6 }} />}
          </View>
        ))}
      </View>
      <View style={{ height: 30 }} />
    </ScrollView>
  );
}

// ---- Sales Report (calculated from the shop orders) ----
function SellerSales({ os, onBack }) {
  const ok = os.filter((o) => o.status !== 'cancelled');
  const today = new Date().toDateString();
  const sum = (l) => l.reduce((t, o) => t + Number(o.total || 0), 0);
  const tdy = ok.filter((o) => new Date(o.created_at).toDateString() === today);
  const delivered = os.filter((o) => o.status === 'delivered');
  const upi = ok.filter((o) => o.pay === 'upi');
  const cod = ok.filter((o) => o.pay !== 'upi' && o.pay !== 'khata');
  const khataOrders = ok.filter((o) => o.pay === 'khata');
  const byProd = {};
  ok.forEach((o) => (o.order_items || []).forEach((i) => {
    const k = i.name || 'Item';
    byProd[k] = byProd[k] || { n: 0, amt: 0 };
    byProd[k].n += 1; byProd[k].amt += Number(i.price) * Number(i.qty);
  }));
  const top = Object.keys(byProd).map((k) => ({ k, ...byProd[k] })).sort((a, b) => b.amt - a.amt).slice(0, 5);
  const maxAmt = top.length ? top[0].amt : 1;
  return (
    <ScrollView style={{ backgroundColor: BG }}>
      <SubHead title="Sales Report" sub={'Based on your latest ' + os.length + ' orders'} color={GREEN} onBack={onBack} />
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', padding: 14, paddingBottom: 4 }}>
        <StatTile ic="💰" v={money(sum(tdy))} label="Today's sales" bg="#dcf5e1" fg={GREEN} />
        <StatTile ic="📈" v={money(sum(ok))} label="Total sales" bg="#e3ecff" fg={BLUE} />
        <StatTile ic="🧾" v={ok.length} label="Orders (not cancelled)" bg="#fff0d6" />
        <StatTile ic="🎉" v={delivered.length} label="Delivered" bg="#e6e8ff" />
      </View>
      <View style={s.card}>
        <Text style={s.h}>Payment methods</Text>
        <View style={[s.rowB, { paddingVertical: 6 }]}><Text style={s.shopN}>💳 UPI</Text><Text style={s.price}>{upi.length + ' · ' + money(sum(upi))}</Text></View>
        <View style={[s.rowB, { paddingVertical: 6 }]}><Text style={s.shopN}>💵 Cash on Delivery</Text><Text style={s.price}>{cod.length + ' · ' + money(sum(cod))}</Text></View>
        <View style={[s.rowB, { paddingVertical: 6 }]}><Text style={s.shopN}>📒 Khata (Udhaar)</Text><Text style={s.price}>{khataOrders.length + ' · ' + money(sum(khataOrders))}</Text></View>
      </View>
      <View style={s.card}>
        <Text style={s.h}>🏆 Top selling products</Text>
        {top.length === 0 && <Text style={s.sub}>No sales yet.</Text>}
        {top.map((t) => (
          <View key={t.k} style={{ marginBottom: 10 }}>
            <View style={s.rowB}><RNText style={s.shopN} numberOfLines={1}>{t.k}</RNText><RNText style={s.price}>{money(t.amt)}</RNText></View>
            <View style={{ height: 8, borderRadius: 4, backgroundColor: '#e8eef9', marginTop: 4 }}>
              <View style={{ height: 8, borderRadius: 4, backgroundColor: GREEN, width: Math.max(6, Math.round((t.amt / maxAmt) * 100)) + '%' }} />
            </View>
          </View>
        ))}
      </View>
      <View style={s.card}>
        <Text style={s.h}>Orders by status</Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
          {ALL_ST.map((k) => <Tag key={k} t={STATUS[k] + ': ' + os.filter((o) => o.status === k).length} kind={k === 'cancelled' ? 'r' : k === 'delivered' ? 'g' : 'b'} />)}
        </View>
      </View>
      <View style={{ height: 30 }} />
    </ScrollView>
  );
}

// ---- Customers Reviews ----
function SellerReviews({ shop, onBack }) {
  const rv = useShopReviews(shop.id, 0);
  const avg = avgRating(rv.list);
  const dist = [5, 4, 3, 2, 1].map((n) => ({ n, c: rv.list.filter((r) => Number(r.rating) === n).length }));
  return (
    <ScrollView style={{ backgroundColor: BG }}>
      <SubHead title="Customers Reviews" sub="What your customers say" color={AMBER} onBack={onBack} />
      <View style={[s.card, { alignItems: 'center', backgroundColor: SURFACE, borderColor: LINE }]}>
        <RNText style={{ fontSize: 44, fontWeight: '800', color: INK }}>{rv.list.length ? avg : '—'}</RNText>
        <Stars v={avg} size={26} />
        <Text style={[s.sub, { marginTop: 4 }]}>{rv.list.length + ' reviews'}</Text>
      </View>
      {rv.list.length > 0 && (
        <View style={s.card}>
          {dist.map((d) => (
            <View key={d.n} style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 6 }}>
              <RNText style={{ width: 24, color: INK, fontWeight: '700' }}>{d.n + '★'}</RNText>
              <View style={{ flex: 1, height: 8, borderRadius: 4, backgroundColor: '#e8eef9' }}>
                <View style={{ height: 8, borderRadius: 4, backgroundColor: GOLD, width: (rv.list.length ? (d.c / rv.list.length) * 100 : 0) + '%' }} />
              </View>
              <RNText style={[s.sub, { width: 22, textAlign: 'right' }]}>{d.c}</RNText>
            </View>
          ))}
        </View>
      )}
      <Msg t={rv.err} />
      {rv.loading && <SkeletonRows count={3} compact />}
      {!rv.loading && rv.list.length === 0 && <Text style={s.empty}>No reviews yet.</Text>}
      {rv.list.map((r, i) => (
        <View key={i} style={s.card}>
          <View style={s.rowB}>
            <RNText style={s.shopN}>{r.customer_name || 'Customer'}</RNText>
            <RNText style={s.sub}>{r.created_at ? when(r.created_at) : ''}</RNText>
          </View>
          <Stars v={Number(r.rating)} size={16} />
          {!!r.comment && <RNText style={{ color: INK, marginTop: 6 }}>{r.comment}</RNText>}
        </View>
      ))}
      <View style={{ height: 30 }} />
    </ScrollView>
  );
}

// ---- Seller notifications: new orders, low stock, vibration alert ----
function SellerNotifications({ os, products, vib, setVib, openOrder, goInventory, onBack }) {
  const fresh = os.filter((o) => o.status === 'new');
  const lowP = products.filter((p) => p.active !== false && Number(p.online_qty) <= Number(p.low_alert || 5));
  return (
    <ScrollView style={{ backgroundColor: BG }}>
      <SubHead title="Notifications" sub="New orders and important shop alerts" color={PINK} onBack={onBack} />
      <NotificationFeed onOpen={(data) => { if (data.order_id) openOrder(data.order_id); }} />
      <View style={[s.card, s.rowB]}>
        <View style={{ flex: 1 }}>
          <Text style={s.shopN}>📳 New order alert (vibration)</Text>
          <Text style={s.sub}>Phone vibrates when a new order arrives</Text>
        </View>
        <Switch value={vib} onValueChange={setVib} trackColor={{ true: PINK }} />
      </View>
      <Text style={[s.h, s.sec]}>🛍️ New orders ({fresh.length})</Text>
      {fresh.length === 0 && <Text style={[s.sub, { marginHorizontal: 14 }]}>No new orders right now.</Text>}
      {fresh.map((o) => (
        <NoteCard key={o.id} ic="🔔" bg="#fff3e3"
          title={'New order ' + orderNo(o) + ' · ' + money(o.total)}
          text={o.customer_name + ' · ' + (o.order_items || []).length + ' items · ' + (o.pay === 'upi' ? 'UPI' : o.pay === 'khata' ? 'Khata' : 'COD')}
          time={when(o.created_at) + ' · ' + minsLeft(o.created_at) + ' min left to respond'}
          onPress={() => openOrder(o.id)}
          right={<Btn small t="Open" onPress={() => openOrder(o.id)} />} />
      ))}
      <Text style={[s.h, s.sec]}>⚠️ Stock alerts ({lowP.length})</Text>
      {lowP.length === 0 && <Text style={[s.sub, { marginHorizontal: 14 }]}>All products have enough stock.</Text>}
      {lowP.slice(0, 8).map((p) => (
        <NoteCard key={p.id} ic="📦" bg="#fff8e6" title={p.name}
          text={Number(p.online_qty) <= 0 ? 'Out of stock' : 'Only ' + qtyLabel(Number(p.online_qty), p.unit) + ' left'}
          onPress={goInventory} right={<Photo url={p.image_url} name={p.name} size={44} />} />
      ))}
      <View style={{ height: 30 }} />
    </ScrollView>
  );
}

// ---------- Seller: More tab = seller profile ----------
function SellerMore({ shop, setShop, lang, onLang, onLogout, os, products, reloadP, page, setPage, openOrder, loadOrders, hasMoreOrders, loadMoreOrders }) {
  const [vib, setVib] = useState(PREF.vib);
  const [payOpen, setPayOpen] = useState(false);
  const [pay, setPay] = useState({ upi_id: shop.upi_id || null, qr_url: shop.qr_url || null });
  const [pmsg, setPmsg] = useState('');
  const [pbusy, setPbusy] = useState(false);
  const toggleVib = (v) => { PREF.vib = v; setVib(v); };
  const langName = (LANGS.find((l) => l[0] === lang) || LANGS[0])[1];
  const newCount = os.filter((o) => o.status === 'new').length;

  // load the saved UPI ID / QR code of this shop
  useEffect(() => {
    let dead = false;
    rpc('get_shop_payment', { p_shop_id: shop.id })
      .then((r) => {
        const x = Array.isArray(r) ? r[0] : r;
        if (!dead && x && typeof x === 'object') setPay({ upi_id: x.upi_id || null, qr_url: x.qr_url || null });
      })
      .catch(() => {});
    return () => { dead = true; };
  }, [shop.id]);

  const hasPay = !!(pay.upi_id || pay.qr_url);
  const saved = (p) => {
    setPay(p); setPayOpen(false); setPmsg('✅ Saved');
    if (setShop) setShop({ ...shop, upi_id: p.upi_id, qr_url: p.qr_url });
  };
  const changePhoto = async () => {
    setPmsg(''); setPbusy(true);
    try {
      const d = await pickShopPhoto();
      if (d) {
        await newRpc('update_my_shop_photo', { p_shop_id: shop.id, p_photo_url: d });
        setShop({ ...shop, photo_url: d }); setPmsg('✅ Shop photo saved');
      }
    } catch (e) { setPmsg(errMsg(e)); }
    setPbusy(false);
  };
  const back = () => setPage(null);

  if (page === 'packages') return <SellerEventPackages shop={shop} products={products} onBack={back} />;
  if (page === 'manage') return <SellerManage shop={shop} setShop={setShop} onBack={back} />;
  if (page === 'hours') return <SellerHours shop={shop} setShop={setShop} onBack={back} />;
  if (page === 'delivery') return <SellerDelivery shop={shop} setShop={setShop} onBack={back} />;
  if (page === 'riders') return <SellerDeliveryPartners shop={shop} onBack={back} />;
  if (page === 'khata') return <SellerKhata shop={shop} onBack={back} />;
  if (page === 'fees') return <SellerFees shop={shop} onBack={back} />;
  if (page === 'cats') return <SellerCategories shop={shop} products={products} onBack={back} onManage={() => setPage('manage')} />;
  if (page === 'inventory') return <SellerInventory shop={shop} products={products} reloadP={reloadP} onBack={back} />;
  if (page === 'deals') return <SellerDeals shop={shop} setShop={setShop} onBack={back} />;
  if (page === 'sales') return <SellerSales os={os} onBack={back} />;
  if (page === 'reviews') return <SellerReviews shop={shop} onBack={back} />;
  if (page === 'transactions') return <SellerTransactions shop={shop} os={os} load={loadOrders} hasMore={hasMoreOrders} loadMore={loadMoreOrders} onBack={back} />;
  if (page === 'support') return <SupportPage onBack={back} color={TEAL} />;
  if (page === 'privacy') return <PrivacyPolicyPage onBack={back} color={BLUE} />;
  if (page === 'deleteAccount') return <DeleteAccountPage onBack={back} onDeleted={onLogout} />;
  if (page === 'notif') {
    return <SellerNotifications os={os} products={products} vib={vib} setVib={toggleVib}
      openOrder={openOrder} goInventory={() => setPage('inventory')} onBack={back} />;
  }

  return (
    <ScrollView style={{ backgroundColor: BG }}>
      {/* hero */}
      <View style={[s.head, { paddingBottom: 70, alignItems: 'center' }]}>
        <TouchableOpacity onPress={changePhoto} activeOpacity={0.85} disabled={pbusy}>
          <View style={{ borderWidth: 3, borderColor: LIME, borderRadius: 45, padding: 2 }}>
            <Photo url={shop.photo_url} name={shop.name} size={80} round />
          </View>
          <View style={[s.camBadge, { right: 0, bottom: 0 }]}><RNText style={{ fontSize: 14 }}>{pbusy ? '⏳' : '📷'}</RNText></View>
        </TouchableOpacity>
        <RNText style={{ color: '#fff', fontSize: 24, fontWeight: '800', marginTop: 12 }} numberOfLines={1}>
          {shop.name + ' ✔'}
        </RNText>
        <RNText style={{ color: '#cfdcf7', marginTop: 4 }} numberOfLines={1}>{catLabel(shop) + ' · ' + shop.area}</RNText>
        <RNText style={{ color: '#cfdcf7', marginTop: 4, fontSize: 12 }}>Tap the photo to change shop photo</RNText>
        <View style={[s.pill, { backgroundColor: shop.is_open ? '#dcf5e1' : '#fbe0db', marginTop: 10 }]}>
          <Text style={{ fontWeight: '800', color: shop.is_open ? '#0a6b3f' : '#9a2314' }}>{shop.is_open ? '● Open' : '● Closed'}</Text>
        </View>
      </View>

      {/* payment account card (overlapping the hero) */}
      <View style={[s.card, { marginTop: -48, padding: 18 }]}>
        <Msg t={pmsg} ok={pmsg.startsWith('✅')} />
        <View style={s.rowB}>
          <Text style={s.h}>Payment Account</Text>
          <Tag t={hasPay ? 'Published' : 'Empty'} kind={hasPay ? 'g' : 'y'} />
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
          {pay.qr_url ? <QrImage url={pay.qr_url} size={78} /> : (
            <View style={[s.mic, { backgroundColor: '#e6e8ff', width: 78, height: 78, borderRadius: 14 }]}>
              <RNText style={{ fontSize: 34 }}>🔳</RNText>
            </View>
          )}
          <View style={{ flex: 1 }}>
            <Text style={s.sub}>UPI ID</Text>
            <RNText style={{ color: INK, fontWeight: '800', fontSize: 16, marginTop: 2 }} numberOfLines={1}>
              {pay.upi_id || '—'}
            </RNText>
            <Text style={[s.sub, { marginTop: 6 }]}>Customers pay you directly and send the UTR number.</Text>
          </View>
        </View>
        <View style={{ height: 10 }} />
        <Btn t={hasPay ? 'Edit UPI ID & QR code' : 'Add UPI ID & QR code'} onPress={() => { setPmsg(''); setPayOpen(true); }}
          style={{ minHeight: 48 }} />
        <Btn kind="o" t="🧾 View Transactions" onPress={() => setPage('transactions')} style={{ minHeight: 44, marginTop: 9 }} />
      </View>

      <Text style={[s.h, { color: '#F3F7FF', marginHorizontal: 14, marginTop: 16, marginBottom: 8, fontSize: 18 }]}>Shop Management</Text>
      <View style={[s.card, { padding: 0, overflow: 'hidden' }]}>
        <MenuRow ic="🏪" bg="#e3ecff" title="Manage Your Shop" sub="Shop photo, details and categories" onPress={() => setPage('manage')} />
        <MenuRow ic="🕒" bg="#fff0d6" title="Business Hours" sub="Set open hours and holidays" onPress={() => setPage('hours')} />
        <MenuRow ic="🚚" bg="#d9f8ec" title="Delivery and Pickup" sub="Manage delivery zones and pickup options" onPress={() => setPage('delivery')} />
        <MenuRow ic="🛵" bg="#e2f5ff" title="Delivery Partners" sub="Rider requests, approvals, performance and assignments" onPress={() => setPage('riders')} />
        <MenuRow ic="📍" bg="#e1f7e3" title="Area Delivery Charges" sub="Set delivery fees for different areas" onPress={() => setPage('fees')} />
        <MenuRow ic="📒" bg="#fff0d6" title="Khata Management" sub="Approve customers and manage credit payments" onPress={() => setPage('khata')} />
        <MenuRow ic="💳" bg="#e6e8ff" title="Payment Account" sub="Manage UPI ID and payment QR code" onPress={() => { setPmsg(''); setPayOpen(true); }} last />
      </View>

      <Text style={[s.h, { color: '#F3F7FF', marginHorizontal: 14, marginTop: 16, marginBottom: 8, fontSize: 18 }]}>Products & Sales</Text>
      <View style={[s.card, { padding: 0, overflow: 'hidden' }]}>
        <MenuRow ic="🗂️" bg="#ece4fb" title="Categories" sub="Manage your product categories" onPress={() => setPage('cats')} />
        <MenuRow ic="📦" bg="#d9f6ff" title="Inventory" sub="Track stock and manage inventory" onPress={() => setPage('inventory')} />
        <MenuRow ic="🏷️" bg="#fde4ea" title="Deals and Offers" sub="Create and manage deals and discounts" onPress={() => setPage('deals')} />
        <MenuRow ic="🎉" bg="#e3f7ef" title="Event Packages" sub="Wedding, birthday, puja and event bundles" onPress={() => setPage('packages')} />
        <MenuRow ic="📈" bg="#e1f7e3" title="Sales Report" sub="View sales performance and reports" onPress={() => setPage('sales')} />
        <MenuRow ic="⭐" bg="#fff3c4" title="Customers Reviews" sub="View customer ratings and feedback" onPress={() => setPage('reviews')} last />
      </View>

      <Text style={[s.h, { color: '#F3F7FF', marginHorizontal: 14, marginTop: 16, marginBottom: 8, fontSize: 18 }]}>Support & Account</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between',
        paddingHorizontal: 14 }}>
        <ProfTile ic="🔔" bg="#fde4ea" title="Notification" sub="New orders & stock alerts" badge={newCount > 0 ? newCount : null}
          onPress={() => setPage('notif')} />
        <ProfTile ic="🌐" bg="#e3ecff" title="Language" sub={langName} onPress={() => onLang('pick')} />
        <ProfTile ic="🎧" bg="#dcf5e9" title="Customer Support" sub={SUPPORT_PHONE} onPress={() => setPage('support')} />
        <ProfTile ic="🔒" bg="#e3ecff" title="Privacy Policy" sub="How NearKart uses your information" onPress={() => setPage('privacy')} />
        <ProfTile ic="🗑️" bg="#fdecef" title="Delete Account" sub="Permanently remove your shop and account" onPress={() => setPage('deleteAccount')} danger />
        <ProfTile ic="↪" bg="#fdecef" title="Log Out" sub="Logout from your seller account" onPress={onLogout} danger />
      </View>

      <View style={{ height: 30 }} />
      {payOpen && (
        <PaymentSheet shop={shop} initial={pay} onClose={() => setPayOpen(false)} onSaved={saved} />
      )}
    </ScrollView>
  );
}


function SellerEventPackages({ shop, products, onBack }) {
 const [rows,setRows]=useState([]),[loading,setLoading]=useState(true),[editing,setEditing]=useState(false);
 const [id,setId]=useState(null),[title,setTitle]=useState(''),[description,setDescription]=useState('');
 const [mode,setMode]=useState('calculated'),[fixed,setFixed]=useState(''),[items,setItems]=useState([]);
 const [msg,setMsg]=useState(''),[busy,setBusy]=useState(false);
 const load=async()=>{setLoading(true);try{const r=await rpc('get_shop_event_packages',{p_shop_id:shop.id});setRows(Array.isArray(r)?r:[]);}catch(e){setMsg(errMsg(e));}finally{setLoading(false);}};
 useEffect(()=>{load();},[shop.id]);
 const fresh=()=>{setId(null);setTitle('');setDescription('');setMode('calculated');setFixed('');setItems([]);setMsg('');setEditing(true);};
 const edit=p=>{setId(p.id);setTitle(p.title||'');setDescription(p.description||'');setMode(p.pricing_mode||'calculated');setFixed(p.fixed_price==null?'':String(p.fixed_price));setItems((p.items||[]).map(x=>({product_id:x.product_id,qty:String(x.qty||1),compulsory:!!x.compulsory})));setEditing(true);};
 const toggle=p=>setItems(old=>old.some(x=>x.product_id===p.id)?old.filter(x=>x.product_id!==p.id):[...old,{product_id:p.id,qty:'1',compulsory:false}]);
 const update=(pid,patch)=>setItems(old=>old.map(x=>x.product_id===pid?{...x,...patch}:x));
 const chosen=items.map(x=>({...x,product:products.find(p=>p.id===x.product_id)})).filter(x=>x.product);
 const total=chosen.reduce((n,x)=>n+Number(x.product.price||0)*Number(x.qty||0),0);
 const save=async()=>{if(!title.trim()||!items.length){setMsg('Package name aur kam se kam ek product zaroori hai.');return;}if(items.some(x=>!/^[0-9]+$/.test(x.qty)||Number(x.qty)<1||Number(x.qty)>999)){setMsg('Quantity 1 se 999 honi chahiye.');return;}if(mode==='fixed'&&Number(fixed)<=0){setMsg('Valid special price enter karo.');return;}setBusy(true);try{await rpc('seller_save_event_package',{p_shop_id:shop.id,p_package_id:id,p_title:title.trim(),p_description:description.trim()||null,p_pricing_mode:mode,p_fixed_price:mode==='fixed'?Number(fixed):null,p_items:items.map(x=>({product_id:x.product_id,qty:Number(x.qty),compulsory:!!x.compulsory}))});setEditing(false);setMsg('✅ Package saved');await load();}catch(e){setMsg(errMsg(e));}finally{setBusy(false);}};
 const remove=p=>Alert.alert('Delete package?',p.title,[{text:'Cancel',style:'cancel'},{text:'Delete',style:'destructive',onPress:async()=>{try{await rpc('seller_delete_event_package',{p_shop_id:shop.id,p_package_id:p.id});setMsg('✅ Package deleted');await load();}catch(e){setMsg(errMsg(e));}}}]);
 if(editing)return <ScrollView keyboardShouldPersistTaps="handled" style={{flex:1,backgroundColor:BG}}><Head title={id?'Edit Event Package':'Create Event Package'} color={TEAL} sub="Products from your own shop only"/><View style={s.card}>
  <Field label="Package Name" value={title} onChangeText={setTitle} placeholder="Wedding Essentials Package"/>
  <Field label="Description (optional)" value={description} onChangeText={setDescription} placeholder="Items for your special occasion"/>
  <Text style={s.label}>Price type</Text><View style={{flexDirection:'row',gap:8,marginBottom:10}}><Btn small kind={mode==='calculated'?'b':'o'} t="Automatic total" onPress={()=>setMode('calculated')}/><Btn small kind={mode==='fixed'?'b':'o'} t="Special fixed price" onPress={()=>setMode('fixed')}/></View>
  {mode==='fixed'?<Field label="Special Price (₹)" value={fixed} onChangeText={setFixed} placeholder="Enter price"/>:<Text style={s.sub}>Automatic total: {money(total)}</Text>}
  <Text style={[s.h,{marginTop:15}]}>Select products ({items.length})</Text>
  {products.filter(p=>p.active!==false).map(p=>{const on=items.some(x=>x.product_id===p.id);return <TouchableOpacity key={p.id} onPress={()=>toggle(p)} style={[s.prow,{borderBottomWidth:1,borderBottomColor:LINE}]}><Photo url={p.image_url} name={p.name} size={44}/><View style={{flex:1}}><RNText style={s.shopN}>{p.name}</RNText><Text style={s.sub}>{money(p.price)} · Stock {p.online_qty}</Text></View><Tag t={on?'✓ Added':'+ Add'} kind={on?'g':'b'}/></TouchableOpacity>;})}
  {chosen.map(x=><View key={x.product_id} style={{paddingVertical:9,borderBottomWidth:1,borderBottomColor:LINE}}><RNText style={s.shopN}>{x.product.name}</RNText><View style={{flexDirection:'row',alignItems:'center',gap:8,marginTop:7}}><Text style={s.label}>Qty</Text><TextInput style={[s.input,{width:70,marginBottom:0}]} value={x.qty} keyboardType="number-pad" onChangeText={v=>update(x.product_id,{qty:v.replace(/[^0-9]/g,'').slice(0,3)})}/><TouchableOpacity onPress={()=>update(x.product_id,{compulsory:!x.compulsory})}><Tag t={x.compulsory?'🔒 Compulsory':'Optional'} kind={x.compulsory?'y':'b'}/></TouchableOpacity><TouchableOpacity onPress={()=>toggle(x.product)}><Text style={{color:RED,fontWeight:'800'}}>Remove</Text></TouchableOpacity></View></View>)}
  <Msg t={msg} ok={msg.startsWith('✅')}/><Btn t={busy?'Saving…':'Save Package'} disabled={busy} onPress={save}/><Btn kind="o" t="Cancel" onPress={()=>setEditing(false)} style={{marginTop:8}}/>
 </View></ScrollView>;
 return <ScrollView style={{flex:1,backgroundColor:BG}}><Head title="Event Packages" color={TEAL} sub="Wedding, birthday, puja and event bundles" right={<Btn small t="+ Create" onPress={fresh}/>}/><View style={s.card}><Msg t={msg} ok={msg.startsWith('✅')}/>{loading&&<SkeletonRows count={2} compact/>}{!loading&&rows.length===0&&<Text style={s.empty}>No packages created yet.</Text>}{rows.map(p=><View key={p.id} style={[s.prow,{borderBottomWidth:1,borderBottomColor:LINE}]}><View style={{flex:1}}><RNText style={s.shopN}>{p.title}</RNText><Text style={s.sub}>{(p.items||[]).length} products · {p.pricing_mode==='fixed'?'Special '+money(p.fixed_price):'Automatic price'}</Text></View><Btn small kind="o" t="Edit" onPress={()=>edit(p)}/><Btn small kind="r" t="Delete" onPress={()=>remove(p)}/></View>)}<Btn kind="o" t="← Back to More" onPress={onBack} style={{marginTop:12}}/></View></ScrollView>;
}

// ======================================================================
// SELLER: transactions for this shop (existing seller order feed only)
// ======================================================================
function SellerTransactions({ shop, os, load, hasMore, loadMore, onBack }) {
  return (
    <View style={{ flex: 1, backgroundColor: BG }}>
      <Head title="Shop Transactions" sub={shop.name + ' · Buyer and payment details'} color={TEAL} onBack={onBack} right={<TouchableOpacity onPress={load}><Text style={{ color: '#fff', fontWeight: '800' }}>↻</Text></TouchableOpacity>} />
      <ScrollView style={{ flex: 1 }} refreshControl={<RefreshControl refreshing={false} onRefresh={load} />}>
        {(os || []).length === 0 && <Text style={s.empty}>No transactions found.</Text>}
        {(os || []).map((o) => <TransactionCard key={o.id} o={o} seller />)}
        {!!hasMore && <View style={{ padding: 14 }}><Btn kind="o" t="Load more transactions" onPress={loadMore} /></View>}
        <View style={{ height: 24 }} />
      </ScrollView>
    </View>
  );
}

// ======================================================================
// TAB BAR
// ======================================================================
const TAB_ICON_NAMES = {
  '📊': 'stats-chart-outline', '📋': 'clipboard-outline', '➕': 'add-circle-outline',
  '📦': 'cube-outline', '⋯': 'ellipsis-horizontal', '🏠': 'home-outline',
  '🗂️': 'grid-outline', '🛒': 'cart-outline', '👤': 'person-outline',
};
function TabBar({ tabs, cur, onPick, bottomInset = 0 }) {
  const { width: screenWidth } = useWindowDimensions();
  const iconSize = Math.min(25, Math.max(20, Math.round(screenWidth * 0.064)));
  const labelSize = screenWidth < 350 ? 9 : 10;
  return (
    <View style={[s.tabbarOuter, { paddingHorizontal: screenWidth < 350 ? 7 : 12, paddingBottom: Math.max(bottomInset, 10) }]}>
      <View style={s.tabbar}>
        {tabs.map(([k, ic, label, badge]) => (
          <TouchableOpacity key={k} style={[s.tab, cur === k && s.tabOn]} onPress={() => onPick(k)} activeOpacity={0.8}>
            <View style={s.tabIconWrap}>
              <Ionicons name={TAB_ICON_NAMES[ic] || "apps-outline"} size={iconSize} color={cur === k ? BLUE : MUTE} />
              {!!badge && <View style={s.badge}><RNText style={s.badgeT}>{badge}</RNText></View>}
            </View>
            <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} style={[s.tabT, { fontSize: labelSize }, cur === k && { color: BLUE, fontWeight: '900' }]}>{label}</Text>
          </TouchableOpacity>
        ))}
      </View>
    </View>
  );
}
function SellerSubscription({ shop, setShop, onClose }) {
  const firstPaymentDue = shop.first_subscription_paid !== true;
  const subscriptionAmount = 29;
  const subscriptionTitle = firstPaymentDue ? 'First-time seller registration' : 'Seller subscription renewal';
  const [utr, setUtr] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [history, setHistory] = useState([]);
  const load = useCallback(() => {
    newRpc('get_my_shop_subscription_payments', { p_shop_id: shop.id })
      .then((r) => setHistory(unwrapList(r)))
      .catch((e) => setMsg(errMsg(e)));
  }, [shop.id]);
  useEffect(() => { load(); }, [load]);
  const payNow = async () => {
    const clean = utr.trim().replace(/\s+/g, '').toUpperCase();
    if (!/^[A-Z0-9]{6,32}$/.test(clean)) { setMsg('Enter the UTR / transaction reference from your UPI payment.'); return; }
    setBusy(true); setMsg('');
    try {
      await newRpc('submit_shop_subscription_payment', { p_shop_id: shop.id, p_utr: clean });
      setUtr('');
      setMsg('Payment request submitted. Admin will verify the bank credit and approve it.');
      load();
    } catch (e) { setMsg(errMsg(e)); }
    setBusy(false);
  };
  const openUpi = () => {
    const url = 'upi://pay?pa=9090197580%40ybl&pn=NearKart&am=' + subscriptionAmount + '&cu=INR&tn=NearKart%2030-day%20seller%20subscription';
    Linking.openURL(url).catch(() => setMsg('UPI app could not be opened. Pay manually to the UPI ID shown below.'));
  };
  const refreshShop = async () => {
    setBusy(true); setMsg('');
    try {
      let r = await shopRpc('mine');
      if (Array.isArray(r)) r = r[0];
      if (r && r.id) {
        setShop(r);
        if (r.subscription_status === 'active' && r.subscription_expires_at && new Date(r.subscription_expires_at).getTime() > Date.now()) {
          setMsg('Subscription active. Your shop is now enabled.');
          onClose();
        } else {
          setMsg('Still waiting for admin verification. Please check again later.');
        }
      }
    } catch (e) { setMsg(errMsg(e)); }
    setBusy(false);
  };
  return (
    <View style={{ flex: 1, backgroundColor: BG }}>
      <ScrollView keyboardShouldPersistTaps="handled">
        <View style={[s.head, { backgroundColor: PURPLE }]}>
          <View style={s.rowB}>
            <View style={{ flex: 1 }}>
              <Text style={s.headT}>Shop Subscription</Text>
              <Text style={{ color: '#e6eeff', marginTop: 4 }}>{shop.name || 'Your shop'}</Text>
            </View>
            <TouchableOpacity onPress={onClose} style={{ padding: 10 }}>
              <RNText style={{ color: '#fff', fontSize: 25, fontWeight: '800' }}>✕</RNText>
            </TouchableOpacity>
          </View>
        </View>
        <View style={[s.card, { borderColor: PURPLE, borderWidth: 1.5 }]}>
          <Text style={[s.h, { color: PURPLE }]}>{firstPaymentDue ? '₹29 first payment' : '₹29 / 30 days'}</Text>
          <Text style={s.sub}>{subscriptionTitle} · NearKart seller subscription</Text>
          <RNText style={{ color: INK, lineHeight: 22, marginTop: 10 }}>
            Your subscription helps keep your shop active on the NearKart marketplace. With an active subscription, your shop can be visible to buyers, you can add and publish products, and you can accept incoming orders.
          </RNText>
          <RNText style={{ color: INK, lineHeight: 22, marginTop: 8 }}>
            After 30 days, your shop and existing products can remain visible and buyers can still place orders. However, you cannot accept or confirm new orders until you renew your subscription.
          </RNText>
        </View>
        <View style={s.card}>
          <Text style={s.h}>1. Pay ₹{subscriptionAmount} using UPI</Text>
          <Text style={s.sub}>Tap below to open your UPI app, or pay manually to this UPI ID.</Text>
          <RNText selectable style={{ color: INK, fontSize: 16, fontWeight: '800', marginVertical: 12 }}>
            9090197580@ybl
          </RNText>
          <Btn t={'Pay ₹' + subscriptionAmount + ' with UPI'} onPress={openUpi} />
          <Text style={[s.sub, { marginTop: 10 }]}>Make sure the payment is successful before submitting the UTR.</Text>
        </View>
        <View style={s.card}>
          <Text style={s.h}>2. Submit payment reference</Text>
          <Field label="UPI UTR / Transaction Reference" value={utr} onChangeText={setUtr}
            autoCapitalize="characters" placeholder="Enter UTR number" />
          <Btn t={busy ? 'Please wait...' : 'Submit payment for verification'} onPress={payNow} disabled={busy} />
          <Text style={[s.sub, { marginTop: 9 }]}>
            UTR submission is not automatic approval. NearKart admin will check the actual bank credit. Your 30 days start only after admin approval.
          </Text>
          <Msg t={msg} />
          <View style={{ marginTop: 10 }}>
            <Btn kind="o" t={busy ? 'Please wait...' : 'Refresh approval status'} onPress={refreshShop} disabled={busy} />
          </View>
        </View>
        {history.length > 0 && (
          <View style={s.card}>
            <Text style={s.h}>Payment request history</Text>
            {history.map((p) => (
              <View key={p.id} style={{ paddingVertical: 8, borderTopWidth: 1, borderTopColor: LINE }}>
                <RNText style={{ color: INK, fontWeight: '700' }}>₹{p.amount} · {p.status.toUpperCase()}</RNText>
                <RNText style={s.sub}>UTR: {p.utr} · {p.submitted_at ? new Date(p.submitted_at).toLocaleString() : ''}</RNText>
                {!!p.review_note && <RNText style={s.sub}>{p.review_note}</RNText>}
              </View>
            ))}
          </View>
        )}
        <View style={{ height: 24 }} />
      </ScrollView>
    </View>
  );
}

// ======================================================================
// SELLER APP (Partner Hub)
// ======================================================================
function SellerApp({ shop, setShop, lang, onLang, onLogout, categoryVersion }) {
  const insets = useSafeAreaInsets();
  const [tab, setTab] = useState('dash');
  const [sellerUiDesign, setSellerUiDesign] = useState(null);
  const loadSellerDashboardDesign = useCallback(async () => {
    try {
      const rows = await api('/rest/v1/app_ui_designs?select=id,name,config,version,published_at&app_target=eq.seller&screen_key=eq.dashboard&status=eq.published&limit=1');
      const next = Array.isArray(rows) && rows[0] && rows[0].config ? rows[0] : null;
      setSellerUiDesign((previous) => previous?.id === next?.id && previous?.version === next?.version ? previous : next);
    } catch (e) { console.log('Seller dashboard design load error:', e?.message || e); }
  }, []);
  useEffect(() => { loadSellerDashboardDesign(); const timer = setInterval(loadSellerDashboardDesign, 30000); return () => clearInterval(timer); }, [loadSellerDashboardDesign]);
  const [selId, setSelId] = useState(null);
  const [morePage, setMorePage] = useState(null);
  const [products, setProducts] = useState([]);
  const [perr, setPerr] = useState('');
  const [productsLoading, setProductsLoading] = useState(true);
  const productsCacheReady = useRef(false);
  const [addOpen, setAddOpen] = useState(false);
  const isSubActive = shop.subscription_status === 'active' &&
    !!shop.subscription_expires_at && new Date(shop.subscription_expires_at).getTime() > Date.now();
  const [subscriptionOpen, setSubscriptionOpen] = useState(!isSubActive);
  const { os, load, err: oerr, alertMsg, clearAlert, hasMore, loadMore } = useOrders(shop.id);
  const reloadP = useCallback(async (force = true) => {
    const cacheKey = 'seller_products_' + shop.id;
    const now = Date.now();
    if (!productsCacheReady.current) {
      productsCacheReady.current = true;
      try {
        const rawCache = await store.get(cacheKey);
        if (rawCache) {
          const cached = JSON.parse(rawCache);
          if (Array.isArray(cached.rows)) setProducts(cached.rows);
          if (!force && cached.savedAt && now - cached.savedAt < 60000) {
            setProductsLoading(false);
            return;
          }
        }
      } catch (e) { /* ignore invalid local cache */ }
    }
    try {
      const r = await rpc('seller_get_products', { p_shop_id: shop.id });
      const rows = unwrapList(r);
      setProducts(rows); setPerr('');
      store.set(cacheKey, JSON.stringify({ rows, savedAt: Date.now() }));
    } catch (e) { setPerr(errMsg(e)); }
    finally { setProductsLoading(false); }
  }, [shop.id]);
  useEffect(() => { reloadP(false); }, [reloadP, categoryVersion]);
  useEffect(() => { if (isSubActive) setSubscriptionOpen(false); }, [isSubActive]);
  const newCount = os.filter((o) => o.status === 'new').length;
  const pick = (k) => {
    if (k === 'add') {
      if (!isSubActive) { setSubscriptionOpen(true); return; }
      setTab('products'); setAddOpen(true); return;
    }
    setSelId(null); if (k === 'more') setMorePage(null); setTab(k);
  };
  const goTab = (k) => { setSelId(null); setTab(k); };
  const openOrder = (id) => { setTab('orders'); setSelId(id); };
  const openNotif = () => { setSelId(null); setMorePage('notif'); setTab('more'); };
  useEffect(() => {
    if (!Notif) return undefined;
    const handleResponse = (response) => {
      const data = response?.notification?.request?.content?.data || {};
      if (data.order_id) openOrder(data.order_id);
      else if (data.shop_id || data.offer_id) openNotif();
    };
    const sub = Notif.addNotificationResponseReceivedListener(handleResponse);
    Notif.getLastNotificationResponseAsync?.().then((response) => { if (response) handleResponse(response); Notif.clearLastNotificationResponseAsync?.().catch(() => {}); }).catch(() => {});
    return () => sub?.remove?.();
  }, []);
  let body = null;
  if (tab === 'dash') {
    body = <SellerDash shop={shop} setShop={setShop} os={os} products={products}
      goTab={goTab} openOrder={openOrder} reloadP={reloadP} ordersErr={oerr} onBell={openNotif} uiDesign={sellerUiDesign} />;
  } else if (tab === 'orders') {
    body = <SellerOrders shop={shop} os={os} load={load} selId={selId} setSel={setSelId} err0={oerr}
      hasMore={hasMore} loadMore={loadMore} />;
  } else if (tab === 'products') {
    body = <SellerProducts shop={shop} setShop={setShop} products={products} reloadP={reloadP} productsLoading={productsLoading}
      addOpen={addOpen} setAddOpen={setAddOpen} perr={perr} canManage={isSubActive}
      onRequireSubscription={() => setSubscriptionOpen(true)} />;
  } else {
    body = <SellerMore shop={shop} setShop={setShop} lang={lang} onLang={onLang} onLogout={onLogout}
      os={os} products={products} reloadP={reloadP} page={morePage} setPage={setMorePage} openOrder={openOrder}
      loadOrders={load} hasMoreOrders={hasMore} loadMoreOrders={loadMore} />;
  }
  return (
    <View style={{ flex: 1, backgroundColor: BG }}>
      {subscriptionOpen ? (
        <SellerSubscription shop={shop} setShop={setShop} onClose={() => setSubscriptionOpen(false)} />
      ) : (
        <>
          {!isSubActive && (
            <TouchableOpacity onPress={() => setSubscriptionOpen(true)}
              style={{ backgroundColor: '#fff3d6', paddingHorizontal: 14, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#f0d79b' }}>
              <RNText style={{ color: '#8a5700', fontWeight: '800' }}>
                {shop.subscription_status === 'active' ? 'Subscription expired' : 'Subscription required'} · {shop.first_subscription_paid !== true ? '₹29 first payment' : '₹29 / 30 days'} · Tap to pay or check status
              </RNText>
            </TouchableOpacity>
          )}
          {!!alertMsg && (
            <TouchableOpacity style={s.alertBar} onPress={() => { clearAlert(); setSelId(null); setTab('orders'); }}>
              <Text style={{ color: '#fff', fontWeight: '800' }}>{alertMsg}</Text>
              <Text style={{ color: '#fff' }}>Tap to view</Text>
            </TouchableOpacity>
          )}
          <View style={{ flex: 1 }}>{body}</View>
          <TabBar cur={tab} onPick={pick} bottomInset={insets.bottom} tabs={[
            ['dash', '📊', 'Dashboard'],
            ['orders', '📋', 'Orders', newCount > 0 ? newCount : null],
            ['add', '➕', 'Add'],
            ['products', '📦', 'Products'],
            ['more', '⋯', 'More'],
          ]} />
        </>
      )}
    </View>
  );
}

const payShort = (o) => (o.pay === 'upi' ? 'UPI' : o.pay === 'khata' ? 'Khata' : 'Cash on Delivery');

// find the delivery fee of the buyer's area (longest matching area name wins)
function matchFee(fees, text) {
  const normalize = (v) => String(v || '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
  const addressTokens = new Set(normalize(text).split(' ').filter((x) => x.length >= 3));
  let best = null;
  (fees || []).forEach((f) => {
    const area = normalize(f.area);
    const tokens = area.split(' ').filter((x) => x.length >= 3);
    const matches = tokens.length > 0 && tokens.every((token) => addressTokens.has(token));
    if (matches && (!best || area.length > normalize(best.area).length)) best = f;
  });
  return best;
}

// ---- ledger list (orders + payments) ----
function LedgerList({ entries }) {
  if (!entries.length) return <Text style={s.sub}>No entries yet.</Text>;
  return (
    <View>
      {entries.map((e, i) => (
        <View key={i} style={[s.rowB, { paddingVertical: 8, borderTopWidth: i ? 1 : 0, borderTopColor: LINE }]}>
          <View style={{ flex: 1 }}>
            <RNText style={s.shopN}>{e.kind === 'order' ? '🧾 Order ' + (e.ref ? '#' + e.ref : '') : '💵 Payment'}</RNText>
            <RNText style={s.sub}>{when(e.at)}{e.note ? ' · ' + e.note : ''}</RNText>
            {e.kind === 'order' && Array.isArray(e.items) && e.items.slice(0, 5).map((item, j) => (
              <RNText key={j} style={[s.sub, { marginTop: 3, color: INK }]} numberOfLines={1}>
                {(item.name || item.product_name || item.title || 'Item') + ' · ' + String(item.qty || 1) + ' × ' + money(Number(item.price || 0))}
              </RNText>
            ))}
          </View>
          <RNText style={{ fontWeight: '800', color: e.kind === 'order' ? RED : GREEN }}>
            {(e.kind === 'order' ? '+ ' : '- ') + money(Number(e.amount))}
          </RNText>
        </View>
      ))}
    </View>
  );
}

// ---- Buyer: apply for Khata on a shop page ----
function KhataApply({ shop, profile }) {
  const [st, setSt] = useState(null);
  const [bal, setBal] = useState(0);
  const [expiresAt, setExpiresAt] = useState(null);
  const [limitExpired, setLimitExpired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const load = useCallback(() => {
    if (!SESSION) { setSt(''); return; }
    newRpc('khata_my_status', { p_shop_id: shop.id })
      .then((r) => { const x = Array.isArray(r) ? r[0] : r; setSt((x && x.status) || ''); setBal(Number((x && x.balance) || 0)); setExpiresAt(x && x.credit_limit_expires_at || null); setLimitExpired(!x || x.limit_expired === true); })
      .catch(() => setSt(''));
  }, [shop.id]);
  useEffect(() => { load(); }, [load]);
  const apply = async () => {
    if (!SESSION) { Alert.alert('Khata', 'Please login from Profile to apply for Khata.'); return; }
    const name = ((profile && profile.name) || '').trim(), phone = ((profile && profile.phone) || '').trim();
    if (!name || !/^\d{10}$/.test(phone)) { setMsg('Please save your name and 10-digit phone in Profile > Saved Addresses first.'); return; }
    setBusy(true); setMsg('');
    try { await newRpc('khata_apply', { p_shop_id: shop.id, p_name: name, p_phone: phone }); load(); }
    catch (e) { setMsg(errMsg(e)); }
    setBusy(false);
  };
  if (st === null) return null;
  return (
    <View style={[s.card, { backgroundColor: SURFACE, borderColor: LINE }]}>
      <View style={s.rowB}>
        <Text style={s.h}>📒 Khata (pay later)</Text>
        {st === 'approved' && <Tag t="✔ Approved" kind="g" />}
        {st === 'pending' && <Tag t="Waiting for shop" kind="y" />}
        {st === 'rejected' && <Tag t="Rejected" kind="r" />}
      </View>
      {st === 'approved' && (
        <View>
          <RNText style={s.sub}>{'Current due: ' + money(bal)}</RNText>
          <RNText style={[s.sub, { marginTop: 4, color: limitExpired ? RED : GREEN }]}>
            {limitExpired ? 'Your one-month credit limit has expired. Ask the shop to set a new limit.' :
              'Credit limit valid until ' + (expiresAt ? new Date(expiresAt).toLocaleString() : '—') + '. You can use Khata at checkout while credit is available.'}
          </RNText>
        </View>
      )}
      {st === 'pending' && <Text style={s.sub}>The shop owner will approve or reject your request.</Text>}
      {(st === '' || st === 'rejected') && (
        <View>
          <Text style={s.sub}>Apply to buy on credit from this shop and pay later.</Text>
          <Btn small t={busy ? 'Please wait...' : st === 'rejected' ? 'Apply again' : 'Apply for Khata'} onPress={apply}
            disabled={busy} style={{ marginTop: 8, alignSelf: 'flex-start' }} />
        </View>
      )}
      <Msg t={msg} />
    </View>
  );
}

// ---- Buyer: Khata page (all shops, dues, UPI ID + QR to pay) ----
function BuyerKhata({ session, onBack }) {
  const [list, setList] = useState([]);
  const [ld, setLd] = useState(false);
  const [err, setErr] = useState('');
  const [payA, setPayA] = useState(null);       // account whose UPI details are shown
  const [payInfo, setPayInfo] = useState(null);
  const [payLd, setPayLd] = useState(false);
  const [payErr, setPayErr] = useState('');
  const [led, setLed] = useState(null);         // account whose ledger is shown
  const [entries, setEntries] = useState([]);
  const [ledLd, setLedLd] = useState(false);
  const [ledErr, setLedErr] = useState('');
  const load = useCallback(() => {
    if (!session) { setList([]); return; }
    setLd(true);
    kRpc(KHATA.myAccounts())
      .then((r) => { setList(unwrapList(r)); setErr(''); })
      .catch((e) => setErr(errMsg(e))).finally(() => setLd(false));
  }, [session]);
  useEffect(() => { load(); }, [load]);
  const openPay = (a) => {
    setPayA(a); setPayInfo(null); setPayErr(''); setPayLd(true);
    rpc('get_shop_payment', { p_shop_id: a.shop_id })
      .then((r) => { const x = Array.isArray(r) ? r[0] : r; setPayInfo(x && typeof x === 'object' ? x : null); })
      .catch((e) => setPayErr(errMsg(e))).finally(() => setPayLd(false));
  };
  const openLedger = (a) => {
    setLed(a); setEntries([]); setLedErr(''); setLedLd(true);
    kRpc(KHATA.ledger(a.account_id))
      .then((r) => setEntries(unwrapList(r)))
      .catch((e) => setLedErr(errMsg(e))).finally(() => setLedLd(false));
  };
  const upi = payInfo && payInfo.upi_id ? String(payInfo.upi_id) : '';
  const qr = payInfo && payInfo.qr_url ? String(payInfo.qr_url) : '';
  return (
    <View style={{ flex: 1 }}>
      <ScrollView style={{ backgroundColor: BG }} refreshControl={<RefreshControl refreshing={ld} onRefresh={load} />}>
        <Head title="My Khata" sub="Credit balance and payment history" color={AMBER} onBack={onBack} />
        {!session && <Text style={s.empty}>Login or sign up to continue</Text>}
        <Msg t={err} />
        {session && !ld && !err && list.length === 0 && (
          <Text style={s.empty}>No Khata accounts yet. Open a shop and tap "Apply for Khata".</Text>
        )}
        {list.map((a) => (
          <View key={a.account_id} style={s.card}>
            <View style={s.rowB}>
              <RNText style={[s.shopN, { flex: 1 }]} numberOfLines={1}>{a.shop_name || 'Shop'}</RNText>
              {a.status === 'approved' && <Tag t="✔ Approved" kind="g" />}
              {a.status === 'pending' && <Tag t="Waiting for shop" kind="y" />}
              {a.status === 'rejected' && <Tag t="Rejected" kind="r" />}
            </View>
            {a.status === 'approved' && (
              <View>
                <View style={[s.rowB, { marginTop: 8 }]}>
                  <Text style={s.sub}>Due amount</Text>
                  <RNText style={{ fontSize: 20, fontWeight: '800', color: Number(a.balance) > 0 ? RED : GREEN }}>{money(Number(a.balance || 0))}</RNText>
                </View>
                <View style={[s.rowB, { marginTop: 6 }]}><Text style={s.sub}>Total udhaar</Text><RNText style={{ color: INK, fontWeight: '700' }}>{money(Number(a.total_borrowed || 0))}</RNText></View>
                <View style={[s.rowB, { marginTop: 4 }]}><Text style={s.sub}>Payment made</Text><RNText style={{ color: GREEN, fontWeight: '700' }}>{money(Number(a.total_paid || 0))}</RNText></View>
                {a.credit_limit !== undefined && a.credit_limit !== null && (
                  <View style={[s.rowB, { marginTop: 6 }]}>
                    <Text style={s.sub}>Credit limit</Text>
                    <RNText style={{ color: INK, fontWeight: '700' }}>{money(Number(a.credit_limit))}</RNText>
                  </View>
                )}
                {a.credit_limit !== undefined && a.credit_limit !== null && (
                  <View style={[s.rowB, { marginTop: 6 }]}>
                    <Text style={s.sub}>Available credit</Text>
                    <RNText style={{ color: a.limit_expired ? RED : GREEN, fontWeight: '700' }}>
                      {money(a.limit_expired ? 0 : Math.max(0, Number(a.credit_limit) - Number(a.balance || 0)))}
                    </RNText>
                  </View>
                )}
                <RNText style={[s.sub, { marginTop: 5, color: a.limit_expired ? RED : MUTE }]}>
                  {a.limit_expired ? 'Credit limit expired · ask shop to renew' :
                    'Limit valid until ' + (a.credit_limit_expires_at ? new Date(a.credit_limit_expires_at).toLocaleString() : '—')}
                </RNText>
                {!!a.next_reminder_at && (
                  <RNText style={[s.sub, { marginTop: 5, color: AMBER }]}>
                    {'Payment reminder: ' + new Date(a.next_reminder_at).toLocaleString() + (a.reminder_note ? ' · ' + a.reminder_note : '')}
                  </RNText>
                )}
                <View style={{ flexDirection: 'row', gap: 8, marginTop: 12 }}>
                  <Btn kind="g" t="Pay now" style={{ flex: 1.2 }} onPress={() => openPay(a)} />
                  <Btn kind="o" t="Ledger" style={{ flex: 1 }} onPress={() => openLedger(a)} />
                </View>
              </View>
            )}
          </View>
        ))}
        <View style={{ height: 30 }} />
      </ScrollView>
      {payA && (
        <Sheet onClose={() => setPayA(null)}>
          <View style={s.rowB}>
            <Text style={s.h}>Pay {payA.shop_name || 'shop'}</Text>
            <TouchableOpacity onPress={() => setPayA(null)}><Text style={{ color: MUTE }}>Close</Text></TouchableOpacity>
          </View>
          <RNText style={s.sub}>{'Due ' + money(Number(payA.balance || 0))}</RNText>
          {payLd && <SkeletonRows count={2} compact />}
          <Msg t={payErr} />
          {!payLd && !payErr && !upi && !qr && (
            <Msg t="This shop has not added UPI details yet. Please pay the shop directly." />
          )}
          {!payLd && !payErr && (!!upi || !!qr) && (
            <View style={{ alignItems: 'center', marginTop: 12 }}>
              {!!qr && <QrImage url={qr} />}
              {!!upi && (
                <View style={{ marginTop: 12, alignItems: 'center' }}>
                  <Text style={s.sub}>UPI ID</Text>
                  <RNText selectable style={{ fontSize: 17, fontWeight: '800', color: INK, marginTop: 2 }}>{upi}</RNText>
                  <Btn small kind="o" t="Open UPI app" onPress={() => openUpi(upi, payA.shop_name, Number(payA.balance || 0))}
                    style={{ marginTop: 8 }} />
                </View>
              )}
              <Text style={[s.sub, { marginTop: 12, textAlign: 'center' }]}>After paying, tell the shop so they can record your payment.</Text>
            </View>
          )}
        </Sheet>
      )}
      {led && (
        <Sheet onClose={() => setLed(null)}>
          <View style={s.rowB}>
            <Text style={s.h}>{led.shop_name || 'Shop'}</Text>
            <TouchableOpacity onPress={() => setLed(null)}><Text style={{ color: MUTE }}>Close</Text></TouchableOpacity>
          </View>
          {ledLd && <SkeletonRows count={2} compact />}
          <Msg t={ledErr} />
          <ScrollView style={{ maxHeight: 380 }}><LedgerList entries={entries} /></ScrollView>
        </Sheet>
      )}
    </View>
  );
}

// ---- Seller: Khata Management (approve customers, credit limit, payments, ledger) ----
function SellerKhata({ shop, onBack }) {
  const [list, setList] = useState([]);
  const [tab, setTab] = useState('pending');
  const [ld, setLd] = useState(true);
  const [msg, setMsg] = useState('');
  const [limitA, setLimitA] = useState(null);
  const [limitVal, setLimitVal] = useState('');
  const [payA, setPayA] = useState(null);
  const [reminderA, setReminderA] = useState(null);
  const [reminderAt, setReminderAt] = useState('');
  const [reminderNote, setReminderNote] = useState('');
  const [amt, setAmt] = useState('');
  const [note, setNote] = useState('');
  const [led, setLed] = useState(null);
  const [entries, setEntries] = useState([]);
  const load = useCallback(() => {
    setLd(true);
    kRpc(KHATA.shopAccounts(shop.id))
      .then((r) => setList(unwrapList(r)))
      .catch((e) => setMsg(errMsg(e))).finally(() => setLd(false));
  }, [shop.id]);
  useEffect(() => { load(); }, [load]);
  const shown = list.filter((a) => a.status === tab);
  const decide = async (a, ok) => {
    setMsg('');
    try { await kRpc(KHATA.decide(a.account_id, ok)); setMsg('✅ Saved'); load(); }
    catch (e) { setMsg(errMsg(e)); }
  };
  const openLimit = (a) => {
    setMsg(''); setLimitA(a);
    setLimitVal(a.credit_limit !== undefined && a.credit_limit !== null ? String(a.credit_limit) : '');
  };
  const saveLimit = async () => {
    const v = Number(limitVal);
    if (limitVal === '' || !Number.isFinite(v) || v < 0) { setMsg('Enter a valid credit limit'); return; }
    try { await kRpc(KHATA.setLimit(limitA.account_id, v)); setLimitA(null); setMsg('✅ Saved'); load(); }
    catch (e) { setMsg(errMsg(e)); }
  };
  const openPay = (a) => { setMsg(''); setAmt(''); setNote(''); setPayA(a); };
  const openReminder = (a) => {
    setMsg(''); setReminderA(a); setReminderNote('');
    setReminderAt('');
  };
  const saveReminder = async () => {
    if (!reminderA) return;
    const raw = reminderAt.trim();
    const parsed = new Date(raw.replace(' ', 'T'));
    if (!raw || Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) {
      setMsg('Enter a future date and time in YYYY-MM-DD HH:mm format'); return;
    }
    try {
      await kRpc(KHATA.setReminder(reminderA.account_id, parsed.toISOString(), reminderNote.trim()));
      setReminderA(null); setMsg('✅ Payment reminder scheduled for buyer'); load();
    } catch (e) { setMsg(errMsg(e)); }
  };
  const record = async () => {
    const v = Number(amt);
    if (!(v > 0)) { setMsg('Enter the amount received'); return; }
    try { await kRpc(KHATA.record(payA.account_id, v, note.trim())); setPayA(null); setMsg('✅ Saved'); load(); }
    catch (e) { setMsg(errMsg(e)); }
  };
  const openLedger = (a) => {
    setLed(a); setEntries([]);
    kRpc(KHATA.ledger(a.account_id))
      .then((r) => setEntries(unwrapList(r)))
      .catch((e) => setMsg(errMsg(e)));
  };
  return (
    <View style={{ flex: 1 }}>
      <ScrollView keyboardShouldPersistTaps="handled" style={{ backgroundColor: BG }}>
        <Head title="Khata Management" sub="Approve customers and manage credit payments" color={AMBER} onBack={onBack} />
        <Msg t={msg} ok={msg.startsWith('✅')} />
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', padding: 14, paddingBottom: 4 }}>
          {[['pending', 'Requests'], ['approved', 'Approved'], ['rejected', 'Rejected']].map(([k, t]) => (
            <Chip key={k} color={AMBER} t={t + ' ' + list.filter((a) => a.status === k).length} on={tab === k} onPress={() => setTab(k)} />
          ))}
        </View>
        {ld && <SkeletonRows count={3} compact />}
        {!ld && shown.length === 0 && <Text style={s.empty}>No customers in this list.</Text>}
        {shown.map((a) => (
          <View key={a.account_id} style={s.card}>
            <View style={s.rowB}>
              <View style={{ flex: 1 }}>
                <RNText style={s.shopN}>{a.customer_name || 'Customer'}</RNText>
                <RNText style={s.sub}>{a.customer_phone || ''}</RNText>
              </View>
              {!!a.customer_phone && <Btn small kind="o" t="Call" onPress={() => callPhone(a.customer_phone)} />}
            </View>
            {a.status === 'approved' && (
              <View>
                <View style={[s.rowB, { marginTop: 8 }]}>
                  <Text style={s.sub}>Due amount</Text>
                  <RNText style={{ fontSize: 20, fontWeight: '800', color: Number(a.balance) > 0 ? RED : GREEN }}>{money(Number(a.balance || 0))}</RNText>
                </View>
                <View style={[s.rowB, { marginTop: 6 }]}><Text style={s.sub}>Total udhaar</Text><RNText style={{ color: INK, fontWeight: '700' }}>{money(Number(a.total_borrowed || 0))}</RNText></View>
                <View style={[s.rowB, { marginTop: 4 }]}><Text style={s.sub}>Payment made</Text><RNText style={{ color: GREEN, fontWeight: '700' }}>{money(Number(a.total_paid || 0))}</RNText></View>
                {a.credit_limit !== undefined && a.credit_limit !== null && (
                  <View style={[s.rowB, { marginTop: 6 }]}>
                    <Text style={s.sub}>Credit limit</Text>
                    <RNText style={{ color: INK, fontWeight: '700' }}>{money(Number(a.credit_limit))}</RNText>
                  </View>
                )}
                <RNText style={[s.sub, { marginTop: 5, color: a.limit_expired ? RED : GREEN }]}>
                  {a.limit_expired ? 'Limit expired · set a new one-month limit' :
                    'Limit valid until ' + (a.credit_limit_expires_at ? new Date(a.credit_limit_expires_at).toLocaleString() : '—')}
                </RNText>
                {!!a.next_reminder_at && (
                  <RNText style={[s.sub, { marginTop: 5, color: AMBER }]}>
                    {'Reminder: ' + new Date(a.next_reminder_at).toLocaleString()}
                  </RNText>
                )}
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
                  <Btn kind="g" t="Payment received" style={{ flex: 1.4 }} onPress={() => openPay(a)} />
                  <Btn kind="o" t="Limit" style={{ flex: 1 }} onPress={() => openLimit(a)} />
                  <Btn kind="o" t="Reminder" style={{ flex: 1 }} onPress={() => openReminder(a)} />
                  <Btn kind="o" t="Ledger" style={{ flex: 1 }} onPress={() => openLedger(a)} />
                </View>
              </View>
            )}
            {a.status === 'pending' && (
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 12 }}>
                <Btn kind="g" t="Approve" style={{ flex: 1.3 }} onPress={() => decide(a, true)} />
                <Btn kind="r" t="Reject" style={{ flex: 1 }} onPress={() => decide(a, false)} />
              </View>
            )}
            {a.status === 'rejected' && (
              <View style={{ marginTop: 12 }}>
                <Btn small kind="g" t="Approve now" onPress={() => decide(a, true)} style={{ alignSelf: 'flex-start' }} />
              </View>
            )}
          </View>
        ))}
        <View style={{ height: 30 }} />
      </ScrollView>
      {limitA && (
        <Sheet onClose={() => setLimitA(null)}>
          <Text style={s.h}>Set Customer Credit Limit</Text>
          <RNText style={s.sub}>{limitA.customer_name || 'Customer'}</RNText>
          <View style={{ height: 12 }} />
          <Field label="Credit Limit (₹)" value={limitVal} onChangeText={setLimitVal}
            keyboardType="decimal-pad" placeholder="Example: 2000" />
          <Text style={s.sub}>This credit limit is valid for one month from the time you save it. After expiry, set a new limit. Outstanding dues remain payable.</Text>
          <Msg t={msg && !msg.startsWith('✅') ? msg : ''} />
          <Btn kind="g" t="Save Credit Limit" onPress={saveLimit} style={{ minHeight: 50, marginTop: 12 }} />
        </Sheet>
      )}
      {reminderA && (
        <Sheet onClose={() => setReminderA(null)}>
          <Text style={s.h}>Set payment reminder</Text>
          <RNText style={s.sub}>{(reminderA.customer_name || 'Customer') + ' · Due ' + money(Number(reminderA.balance || 0))}</RNText>
          <View style={{ height: 10 }} />
          <Field label="Reminder date & time (YYYY-MM-DD HH:mm)" value={reminderAt}
            onChangeText={setReminderAt} placeholder="2026-11-20 18:00" autoCapitalize="none" />
          <Field label="Note (optional)" value={reminderNote} onChangeText={setReminderNote}
            placeholder="Please clear your Khata due" autoCapitalize="sentences" />
          <Text style={s.sub}>The buyer will receive a NearKart notification at this time.</Text>
          <Msg t={msg && !msg.startsWith('✅') ? msg : ''} />
          <Btn kind="g" t="Schedule reminder" onPress={saveReminder} style={{ minHeight: 50, marginTop: 10 }} />
        </Sheet>
      )}
      {payA && (
        <Sheet onClose={() => setPayA(null)}>
          <Text style={s.h}>Payment received</Text>
          <RNText style={s.sub}>{(payA.customer_name || 'Customer') + ' · Due ' + money(Number(payA.balance || 0))}</RNText>
          <View style={{ height: 10 }} />
          <Field label="Amount received (₹)" value={amt} onChangeText={setAmt} keyboardType="decimal-pad" />
          <Field label="Note (optional)" value={note} onChangeText={setNote} autoCapitalize="sentences" />
          <Msg t={msg && !msg.startsWith('✅') ? msg : ''} />
          <Btn kind="g" t="Save payment" onPress={record} style={{ minHeight: 50 }} />
        </Sheet>
      )}
      {led && (
        <Sheet onClose={() => setLed(null)}>
          <View style={s.rowB}>
            <Text style={s.h}>{led.customer_name || 'Customer'}</Text>
            <TouchableOpacity onPress={() => setLed(null)}><Text style={{ color: MUTE }}>Close</Text></TouchableOpacity>
          </View>
          <ScrollView style={{ maxHeight: 380 }}><LedgerList entries={entries} /></ScrollView>
        </Sheet>
      )}
    </View>
  );
}

// ---- Seller: area wise delivery charges ----
function SellerFees({ shop, onBack }) {
  const [list, setList] = useState([]);
  const [area, setArea] = useState('');
  const [morning, setMorning] = useState('');
  const [afternoon, setAfternoon] = useState('');
  const [evening, setEvening] = useState('');
  const [msg, setMsg] = useState('');
  const load = useCallback(() => {
    newRpc('shop_fees_get', { p_shop_id: shop.id }).then((r) => setList(unwrapList(r))).catch((e) => setMsg(errMsg(e)));
  }, [shop.id]);
  useEffect(() => { load(); }, [load]);
  const add = async () => {
    const m = Number(morning), a = Number(afternoon), e = Number(evening);
    if (!area.trim()) { setMsg('Enter the delivery area name'); return; }
    if ([morning, afternoon, evening].some((v) => v === '') || [m,a,e].some((v) => !Number.isFinite(v) || v < 0 || v > 10000)) {
      setMsg('Enter a valid charge for all three time slots'); return;
    }
    try {
      await newRpc('shop_fee_save_slots', { p_shop_id: shop.id, p_area: area.trim(), p_morning_fee: m, p_afternoon_fee: a, p_evening_fee: e });
      setArea(''); setMorning(''); setAfternoon(''); setEvening('');
      setMsg('✅ Delivery charges saved successfully'); load();
    } catch (err) { setMsg(errMsg(err)); }
  };
  const del = (x) => Alert.alert(x.area, 'Remove this delivery area?', [
    { text: trs('No'), style: 'cancel' },
    { text: trs('Yes'), style: 'destructive', onPress: async () => {
      try { await newRpc('shop_fee_delete', { p_id: x.id }); load(); } catch (err) { setMsg(errMsg(err)); }
    } },
  ]);
  return (
    <ScrollView keyboardShouldPersistTaps="handled" style={{ backgroundColor: BG }}>
      <Head title="Area & Time-Based Delivery Charges" sub="Set separate delivery charges for each service area" color={GREEN} onBack={onBack} />
      <Msg t={msg} ok={msg.startsWith('✅')} />
      <View style={s.card}>
        <Text style={s.h}>➕ Add delivery area</Text>
        <Field label="Area / locality name" value={area} onChangeText={setArea} autoCapitalize="words" placeholder="e.g. Balasore Town, Remuna or Soro" />
        <Text style={[s.sub,{marginTop:8,marginBottom:8,fontWeight:'700'}]}>Set delivery charges by order placement time (IST)</Text>
        <Field label="Morning · 6:00 AM–12:00 PM (₹)" value={morning} onChangeText={setMorning} keyboardType="decimal-pad" placeholder="e.g. 20" />
        <Field label="Afternoon · 12:00 PM–6:00 PM (₹)" value={afternoon} onChangeText={setAfternoon} keyboardType="decimal-pad" placeholder="e.g. 30" />
        <Field label="Evening · 6:00 PM–12:00 AM (₹)" value={evening} onChangeText={setEvening} keyboardType="decimal-pad" placeholder="e.g. 40" />
        <Btn kind="g" t="Save delivery charges" onPress={add} />
        <Text style={[s.sub, { marginTop: 8 }]}>NearKart automatically applies the relevant charge based on the buyer's delivery area and the exact time the order is placed. You can add multiple service areas. Saving an existing area updates its three charges.</Text>
      </View>
      <View style={s.card}>
        <Text style={s.h}>Configured delivery areas ({list.length})</Text>
        {list.length === 0 && <Text style={s.sub}>No area-specific charges configured yet. The shop's standard delivery charge will apply until you add an area.</Text>}
        {list.map((x) => (
          <View key={x.id} style={{ paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: LINE }}>
            <View style={s.rowB}>
              <RNText style={[s.shopN,{flex:1}]}>📍 {x.area}</RNText>
              <TouchableOpacity onPress={() => del(x)}><RNText style={{color:RED,fontWeight:'700'}}>Remove</RNText></TouchableOpacity>
            </View>
            <View style={[s.rowB,{marginTop:8}]}><Text style={s.sub}>Morning · 6 AM–12 PM</Text><RNText style={s.price}>{money(Number(x.morning_fee ?? x.fee ?? 0))}</RNText></View>
            <View style={[s.rowB,{marginTop:4}]}><Text style={s.sub}>Afternoon · 12 PM–6 PM</Text><RNText style={s.price}>{money(Number(x.afternoon_fee ?? x.fee ?? 0))}</RNText></View>
            <View style={[s.rowB,{marginTop:4}]}><Text style={s.sub}>Evening · 6 PM–12 AM</Text><RNText style={s.price}>{money(Number(x.evening_fee ?? x.fee ?? 0))}</RNText></View>
          </View>
        ))}
      </View>
      <View style={{ height: 30 }} />
    </ScrollView>
  );
}


const EMPTY_PROFILE = { name: '', phone: '', address: '', pincode: '' };

// Full-screen animated wordmark. The native blue launch screen stays visible
// while app data loads; then the wordmark and tagline animate before Home.
function StartupBrandSplash({ onFinish, start }) {
  const { width, height } = useWindowDimensions();
  const titleSize = Math.min(56, Math.max(30, Math.round(Math.min(width * 0.12, height * 0.075))));
  const tagSize = Math.min(13, Math.max(9, Math.round(width * 0.03)));
  const titleOpacity = useRef(new Animated.Value(0)).current;
  const titleScale = useRef(new Animated.Value(0.88)).current;
  const taglineOpacity = useRef(new Animated.Value(0)).current;
  const taglineY = useRef(new Animated.Value(12)).current;
  const finishRef = useRef(onFinish);

  useEffect(() => { finishRef.current = onFinish; }, [onFinish]);

  useEffect(() => {
    if (!start) return undefined;
    let cancelled = false;
    let finished = false;
    let animation;
    SplashScreen.hideAsync().catch(() => {}).finally(() => {
      if (cancelled) return;
      animation = Animated.sequence([
        Animated.parallel([
          Animated.timing(titleOpacity, {
            toValue: 1, duration: 700, useNativeDriver: true,
          }),
          Animated.spring(titleScale, {
            toValue: 1, speed: 1.1, bounciness: 5, useNativeDriver: true,
          }),
        ]),
        Animated.parallel([
          Animated.timing(taglineOpacity, {
            toValue: 1, duration: 600, useNativeDriver: true,
          }),
          Animated.timing(taglineY, {
            toValue: 0, duration: 600, useNativeDriver: true,
          }),
        ]),
        Animated.delay(900),
      ]);
      animation.start(({ finished: completed }) => {
        if (completed && !cancelled && !finished) {
          finished = true;
          finishRef.current && finishRef.current();
        }
      });
    });
    return () => {
      cancelled = true;
      if (animation) animation.stop();
    };
  }, [start, titleOpacity, titleScale, taglineOpacity, taglineY]);

  return (
    <View style={{
      flex: 1, backgroundColor: '#073dbb', alignItems: 'center',
      justifyContent: 'center', paddingHorizontal: Math.max(18, Math.min(32, width * 0.07)),
    }}>
      <StatusBar hidden />
      <Animated.View style={{ width: '100%', alignItems: 'center', opacity: titleOpacity, transform: [{ scale: titleScale }] }}>
        <NativeText allowFontScaling={false} numberOfLines={1} adjustsFontSizeToFit style={{
          fontSize: titleSize, fontWeight: '800', letterSpacing: -1.5,
          textShadowColor: 'rgba(0,0,0,0.22)', textShadowOffset: { width: 0, height: 3 }, textShadowRadius: 10 }}>
          <NativeText style={{ color: '#ffffff' }}>Near</NativeText><NativeText style={{ color: '#00C99A' }}>Kart</NativeText>
        </NativeText>
      </Animated.View>
      <Animated.View style={{ width: '100%', marginTop: 18, opacity: taglineOpacity, transform: [{ translateY: taglineY }] }}>
        <NativeText allowFontScaling={false} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}
          style={{ color: '#ffffff', fontSize: tagSize, fontWeight: '700', letterSpacing: 1.2, textAlign: 'center' }}>
          YOUR NEIGHBOURHOOD, YOUR MARKETPLACE
        </NativeText>
      </Animated.View>
      <View style={{
        position: 'absolute', bottom: 42, width: 34, height: 3,
        borderRadius: 3, backgroundColor: 'rgba(255,255,255,0.72)',
      }} />
    </View>
  );
}

function ProfessionalDialog({ dialog, onClose }) {
  const scale = useRef(new Animated.Value(0.92)).current;
  const opacity = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!dialog) return;
    scale.setValue(0.92);
    opacity.setValue(0);
    Animated.parallel([
      Animated.spring(scale, { toValue: 1, speed: 18, bounciness: 5, useNativeDriver: true }),
      Animated.timing(opacity, { toValue: 1, duration: 190, useNativeDriver: true }),
    ]).start();
  }, [dialog]);
  if (!dialog) return null;
  const title = String(dialog.title || 'NearKart');
  const message = String(dialog.message || '');
  const lower = title.toLowerCase();
  const danger = /delete|remove|reject|cancel|deactivate|permanent|failed|error/i.test(lower);
  const success = /success|added|saved|complete|verified/i.test(lower);
  const icon = danger ? 'alert-circle' : success ? 'checkmark-circle' : /permission|camera|photo|gallery/i.test(lower) ? 'shield-checkmark' : 'information-circle';
  const accent = danger ? '#FF7185' : success ? '#55D6B1' : '#4CCFE3';
  const buttons = Array.isArray(dialog.buttons) && dialog.buttons.length ? dialog.buttons : [{ text: 'OK', style: 'default' }];
  const ordered = buttons;
  const run = (button) => {
    onClose();
    if (button && typeof button.onPress === 'function') setTimeout(() => button.onPress(), 80);
  };
  return (
    <Modal visible transparent animationType="fade" statusBarTranslucent onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: 'rgba(2,9,22,0.78)', justifyContent: 'center', alignItems: 'center', padding: 24 }}>
        <Animated.View style={{ width: '100%', maxWidth: 390, backgroundColor: '#102B49', borderRadius: 23, borderWidth: 1, borderColor: '#315579', padding: 21, opacity, transform: [{ scale }], shadowColor: '#000', shadowOpacity: 0.35, shadowRadius: 24, shadowOffset: { width: 0, height: 12 }, elevation: 18 }}>
          <View style={{ width: 52, height: 52, borderRadius: 17, backgroundColor: '#1A4563', alignItems: 'center', justifyContent: 'center', marginBottom: 15 }}>
            <Ionicons name={icon} size={29} color={accent} />
          </View>
          <RNText style={{ color: '#FFFFFF', fontSize: 19, fontWeight: '900', lineHeight: 25 }}>{title}</RNText>
          {!!message && <RNText style={{ color: '#C6D6E8', fontSize: 14, lineHeight: 21, marginTop: 9 }}>{message}</RNText>}
          <View style={{ flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', flexWrap: 'wrap', marginTop: 23, gap: 9 }}>
            {ordered.map((button, index) => {
              const destructive = button.style === 'destructive';
              const cancel = button.style === 'cancel';
              return <TouchableOpacity key={String(button.text || index)} activeOpacity={0.84} onPress={() => run(button)}
                style={{ minWidth: 88, paddingHorizontal: 15, paddingVertical: 11, borderRadius: 12, alignItems: 'center', backgroundColor: cancel ? '#183B5D' : destructive ? '#A93650' : '#20B98A', borderWidth: cancel ? 1 : 0, borderColor: '#426787' }}>
                <RNText style={{ color: cancel ? '#D7E5F3' : '#062D25', fontSize: 13, fontWeight: '900' }}>{button.text || 'OK'}</RNText>
              </TouchableOpacity>;
            })}
          </View>
        </Animated.View>
      </View>
    </Modal>
  );
}


function RiderHome({ session, onLogout }) {
  const [profile, setProfile] = useState(null);
  const [deliveries, setDeliveries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [shopName, setShopName] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [otpValues, setOtpValues] = useState({});
  const refresh = async () => {
    setLoading(true);
    try {
      const p = await rpc('rider_get_my_profile', {});
      const x = Array.isArray(p) ? p[0] : p;
      setProfile(x || null);
      if (x && x.registered) {
        const d = await rpc('rider_get_my_deliveries', {});
        setDeliveries(Array.isArray(d) ? d : (d?.data || []));
        setFullName(x.name || ''); setPhone(x.phone || ''); setMsg('');
      }
    } catch (e) { setMsg(errMsg(e)); }
    finally { setLoading(false); }
  };
  useEffect(() => { refresh(); }, []);
  const activate = async () => {
    if (busy) return;
    setBusy('activate'); setMsg('');
    try {
      const r = await rpc('rider_complete_delivery_partner_invite', { p_name: fullName.trim(), p_phone: phone.trim(), p_shop_name: shopName.trim(), p_code: inviteCode.trim() });
      const x = Array.isArray(r) ? r[0] : r;
      if (!x || x.success !== true) setMsg((x && x.message) || 'Could not verify invitation.');
      else { setMsg('✅ Your delivery partner account is active.'); await refresh(); }
    } catch (e) { setMsg(errMsg(e)); }
    finally { setBusy(''); }
  };
  const toggleOnline = async () => {
    if (!profile || busy) return;
    setBusy('online'); setMsg('');
    try { await rpc('rider_set_online_status', { p_online: !profile.online_status }); await refresh(); }
    catch (e) { setMsg(errMsg(e)); }
    finally { setBusy(''); }
  };
  const pickup = async (orderId) => {
    setBusy(orderId); setMsg('');
    try { await rpc('rider_mark_picked_up', { p_order_id: orderId }); await refresh(); setMsg('Parcel pickup confirmed.'); }
    catch (e) { setMsg(errMsg(e)); }
    finally { setBusy(''); }
  };
  const verifyDelivery = async (orderId) => {
    const code = String(otpValues[orderId] || '').replace(/\D/g, '').slice(0, 6);
    if (code.length !== 6) { setMsg('Enter the buyer 6-digit delivery OTP.'); return; }
    setBusy(orderId); setMsg('');
    try {
      const r = await rpc('rider_verify_delivery_otp', { p_order_id: orderId, p_otp: code });
      const x = Array.isArray(r) ? r[0] : r;
      if (!x || x.success !== true) setMsg((x && x.message) || 'Delivery OTP verification failed.');
      else { setMsg('✅ Product received confirmed. Order delivered.'); await refresh(); }
    } catch (e) { setMsg(errMsg(e)); }
    finally { setBusy(''); }
  };
  if (loading && !profile) return <View style={{ flex: 1, backgroundColor: BG, padding: 18 }}><SkeletonRows count={4} compact /></View>;
  if (!profile || !profile.registered) return (
    <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1, backgroundColor: BG }}>
      <Head title="Delivery Partner Activation" sub={session?.email || 'Verify your seller invitation'} color={TEAL} />
      <View style={[s.card, { margin: 14 }]}>
        <Text style={s.h}>Complete your partner profile</Text>
        <Text style={s.sub}>First confirm your NearKart email from the inbox. Then enter the same details and the 4-digit code provided by your seller. The code is valid for 5 minutes.</Text>
        <View style={{ height: 12 }} />
        <Field label="Full Name" value={fullName} onChangeText={setFullName} />
        <Field label="Phone Number" value={phone} onChangeText={setPhone} keyboardType="phone-pad" />
        <Field label="Shop Name" value={shopName} onChangeText={setShopName} />
        <Field label="Seller's 4-digit Code" value={inviteCode} onChangeText={v => setInviteCode(String(v).replace(/\D/g, '').slice(0, 4))} keyboardType="number-pad" />
        <Msg t={msg} />
        <Btn t={busy === 'activate' ? 'Verifying...' : 'Verify & Activate Account'} disabled={!!busy} onPress={activate} style={{ marginTop: 12, minHeight: 50 }} />
        <Btn kind="o" t="Log Out" onPress={onLogout} style={{ marginTop: 8 }} />
      </View>
    </ScrollView>
  );
  return (
    <ScrollView style={{ flex: 1, backgroundColor: BG }} keyboardShouldPersistTaps="handled">
      <Head title="Delivery Partner Home" sub={profile.name + ' · ' + (profile.rider_code || 'NearKart Rider')} color={TEAL} />
      <View style={[s.card, { margin: 14 }]}>
        <View style={s.rowB}>
          <View style={{ flex: 1 }}>
            <Text style={s.h}>Welcome, {profile.name}</Text>
            <Text style={s.sub}>{profile.phone || ''} · {profile.rider_code}</Text>
            <Text style={s.sub}>Partner shops: {(profile.shops || []).map(x => x.shop_name).join(', ') || 'NearKart'}</Text>
          </View>
          <Tag t={profile.online_status ? 'Online' : 'Offline'} kind={profile.online_status ? 'g' : 'y'} />
        </View>
        <Btn kind={profile.online_status ? 'r' : 'g'} t={busy === 'online' ? 'Updating...' : profile.online_status ? 'Go Offline' : 'Go Online'} disabled={!!busy} onPress={toggleOnline} style={{ marginTop: 12 }} />
      </View>
      <View style={{ paddingHorizontal: 14 }}><Msg t={msg} /></View>
      <View style={[s.card, { marginHorizontal: 14 }]}>
        <View style={s.rowB}><Text style={s.h}>My Deliveries</Text><Tag t={String(deliveries.filter(x => x.status !== 'delivered').length)} kind="b" /></View>
        {deliveries.length === 0 && <Text style={s.sub}>No delivery assigned yet. Stay online for new assignments.</Text>}
        {deliveries.map(o => (
          <View key={o.order_id} style={{ borderTopWidth: 1, borderTopColor: LINE, paddingTop: 12, marginTop: 12 }}>
            <Text style={s.shopN}>Order {o.order_id}</Text>
            <Text style={s.sub}>{o.shop_name} · {o.customer_name || 'Customer'}</Text>
            <Text style={s.sub}>{o.customer_address || o.delivery_area || 'Delivery address unavailable'}</Text>
            <Tag t={String(o.status || '').replace(/_/g, ' ')} kind={o.status === 'delivered' ? 'g' : 'b'} />
            {['accepted','preparing'].includes(o.status) && <Btn kind="g" t={busy === o.order_id ? 'Please wait...' : 'Confirm Parcel Pickup'} disabled={!!busy} onPress={() => pickup(o.order_id)} style={{ marginTop: 10 }} />}
            {o.status === 'out_for_delivery' && <View style={{ marginTop: 10 }}>
              <Field label="Buyer 6-digit Delivery OTP" value={otpValues[o.order_id] || ''} onChangeText={v => setOtpValues(prev => ({ ...prev, [o.order_id]: String(v).replace(/\D/g, '').slice(0, 6) }))} keyboardType="number-pad" />
              <Btn t={busy === o.order_id ? 'Verifying...' : 'Verify OTP · Mark Delivered'} disabled={!!busy} onPress={() => verifyDelivery(o.order_id)} />
            </View>}
          </View>
        ))}
      </View>
      <View style={{ height: 28 }} />
    </ScrollView>
  );
}

function AppContent() {
  const insets = useSafeAreaInsets();
  const [shopCategories, setShopCategories] = useState([]);
  const [productCategories, setProductCategories] = useState([]);
  const [homeCategories, setHomeCategories] = useState([]);
  const [homeDesign, setHomeDesign] = useState(null);
  const loadHomeCategories = useCallback(async () => {
    try {
      const rows = await api('/rest/v1/home_categories?select=id,name,icon_name,image_url,is_active,sort_order&is_active=eq.true&order=sort_order.asc,name.asc');
      const active = (Array.isArray(rows) ? rows : []).filter((x) => x && x.name && x.is_active !== false).map((x) => ({ ...x, k: x.name }));
      setHomeCategories(active);
      return active;
    } catch (e) { console.log('Home categories load error:', e?.message || e); setHomeCategories([]); return []; }
  }, []);
  useEffect(() => {
    loadHomeCategories();
    const timer = setInterval(() => { loadHomeCategories(); }, 30000);
    return () => clearInterval(timer);
  }, [loadHomeCategories]);
  const loadBuyerHomeDesign = useCallback(async () => {
    try {
      let rows = await api('/rest/v1/app_ui_designs?select=id,name,config,version,published_at&app_target=eq.buyer&screen_key=eq.home&status=eq.published&limit=1');
      if (!Array.isArray(rows) || !rows.length) {
        rows = await api('/rest/v1/buyer_homepage_designs?select=id,name,config,version,published_at&status=eq.published&limit=1');
      }
      const next = Array.isArray(rows) && rows[0] && rows[0].config && Array.isArray(rows[0].config.sections) ? rows[0] : null;
      setHomeDesign((previous) => previous?.id === next?.id && previous?.version === next?.version ? previous : next);
      return next;
    } catch (e) {
      console.log('Buyer home design load error:', e?.message || e);
      return null;
    }
  }, []);
  useEffect(() => {
    loadBuyerHomeDesign();
    const timer = setInterval(loadBuyerHomeDesign, 30000);
    return () => clearInterval(timer);
  }, [loadBuyerHomeDesign]);
  const loadShopCategories = useCallback(async () => {
    try {
      const rows = await api('/rest/v1/shop_categories?select=id,name,icon_name,image_url,is_active,sort_order&is_active=eq.true&order=sort_order.asc,name.asc');
      const active = Array.isArray(rows) ? rows.filter(x => x && x.name && x.is_active !== false) : [];
      setShopCategories(active);
      return active;
    } catch (e) { console.log('Shop categories load error:', e?.message || e); setShopCategories([]); return []; }
  }, []);
  useEffect(() => {
    loadShopCategories();
    const timer = setInterval(() => { loadShopCategories(); }, 30000);
    return () => clearInterval(timer);
  }, [loadShopCategories]);
  const loadProductCategories = useCallback(async () => {
    const rows = await api('/rest/v1/product_categories?select=id,name,icon_name,image_url,banner_url,is_active,sort_order,shop_category_id&is_active=eq.true&order=sort_order.asc,name.asc');
    const active = (Array.isArray(rows) ? rows : []).filter((x) => x && x.name && x.is_active !== false);
    setProductCategories((prev) => {
      const same = prev.length === active.length && prev.every((x, i) => x.id === active[i].id && x.name === active[i].name && x.icon_name === active[i].icon_name && x.image_url === active[i].image_url && x.banner_url === active[i].banner_url && x.sort_order === active[i].sort_order && x.shop_category_id === active[i].shop_category_id);
      return same ? prev : active;
    });
    return active;
  }, []);
  const loadCategoryUnitOptions = useCallback(async () => {
    try {
      const rows = await api('/rest/v1/product_category_units?select=category_id,product_categories(name),product_units(name,is_active)&order=category_id.asc');
      const map = {};
      (Array.isArray(rows) ? rows : []).forEach((row) => {
        const categoryName = row?.product_categories?.name;
        const unitName = row?.product_units?.name;
        if (!categoryName || !unitName || row?.product_units?.is_active === false) return;
        const key = normalizeCategoryName(categoryName);
        if (!map[key]) map[key] = [];
        if (!map[key].includes(unitName)) map[key].push(unitName);
      });
      CATEGORY_UNIT_MAP = map;
      setProductCategories((prev) => prev.slice());
    } catch (e) { console.log('Category unit load error:', e?.message || e); }
  }, []);
  useEffect(() => {
    const timer = setInterval(() => { loadCategoryUnitOptions(); }, 30000);
    return () => clearInterval(timer);
  }, [loadCategoryUnitOptions]);
  // Buyer and seller category lists follow the active categories configured by Admin.
  // Admin image_url is used when an icon image is uploaded; otherwise use the unique white outline icon.
  CATS = shopCategories.map((x) => ({
    k: normalizeCategoryName(x.name),
    ic: (x.icon_name && x.icon_name !== 'apps-outline') ? x.icon_name : categoryIconName(x.name),
    bg: '#0a203e',
    image_url: x.image_url || null,
    banner_url: null,
    id: x.id,
  }));
  SHOP_CATS = CATS.map((x) => x.k);
  PROD_CATS = productCategories.map((x) => normalizeCategoryName(x.name));
  const [lang, setLangState] = useState('en');
  const [showLang, setShowLang] = useState(false); // opened ONLY from Profile -> Language
  const [session, setSession] = useState(null);
  const [showFirstLoginTrust, setShowFirstLoginTrust] = useState(false);
  const [appDialog, setAppDialog] = useState(null);
  const [role, setRole] = useState('buyer');
  const [profile, setProfile] = useState(EMPTY_PROFILE);
  const [loc, setLoc] = useState(null);
  const [locOpen, setLocOpen] = useState(false);
  const [shops, setShops] = useState([]);
  const [products, setProducts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [startupReady, setStartupReady] = useState(false);
  const [splashFinished, setSplashFinished] = useState(false);
  const [err, setErr] = useState('');
  const [cart, setCart] = useState(null);
  const [cartReady, setCartReady] = useState(false);
  const [tab, setTab] = useState('home');
  const [activeCategoryTab, setActiveCategoryTab] = useState('For You');
  const [page, setPage] = useState(null); // 'notif' | 'khata' | 'support' | 'addr'
  const [shopSel, setShopSel] = useState(null);
  const [shopCategoryFilter, setShopCategoryFilter] = useState(null);
  const [focusId, setFocusId] = useState(null);
  const [catInit, setCatInit] = useState(null);
  const [done, setDone] = useState(null);
  const [authRole, setAuthRole] = useState(null); // null | 'buyer' | 'seller' | 'rider'
  const [recovery, setRecovery] = useState(null);
  const [myShop, setMyShop] = useState(null);
  const [shopLoading, setShopLoading] = useState(false);
  const [shopErr, setShopErr] = useState('');
  const [wishlist, setWishlist] = useState([]);
  const [recentProducts, setRecentProducts] = useState([]);
  const [savedListsReady, setSavedListsReady] = useState(false);

  useEffect(() => {
    APP_DIALOG_HANDLER = (title, message, buttons, options) => {
      setAppDialog({ title: title || 'NearKart', message: message || '', buttons: Array.isArray(buttons) ? buttons : [], options: options || {} });
    };
    return () => { APP_DIALOG_HANDLER = null; };
  }, []);

  const profKey = useRef('id');
  const lastPushResponse = useRef('');
  const lastUrl = useRef('');
  const lastCategorySignature = useRef(null);
  const [sharedProductRoute, setSharedProductRoute] = useState(null);

  // Open an exact shop/product when a NearKart product link is opened from another app.
  useEffect(() => {
    if (!ExLink || typeof ExLink.getInitialURL !== 'function') return undefined;
    const handleSharedUrl = (url) => {
      const match = String(url || '').match(/^nearkart:\/\/product\/([^/?#]+)\/([^/?#]+)/i);
      if (match) setSharedProductRoute({ shopId: decodeURIComponent(match[1]), productId: decodeURIComponent(match[2]) });
    };
    ExLink.getInitialURL().then(handleSharedUrl).catch(() => {});
    const sub = typeof ExLink.addEventListener === 'function' ? ExLink.addEventListener('url', (event) => handleSharedUrl(event && event.url)) : null;
    return () => { if (sub && sub.remove) sub.remove(); };
  }, []);

  useEffect(() => {
    if (!sharedProductRoute || !shops.length) return;
    const targetShop = shops.find((item) => String(item.id) === String(sharedProductRoute.shopId));
    if (targetShop) {
      setPage(null);
      setTab('home');
      setFocusId(sharedProductRoute.productId);
      setShopSel(targetShop);
    } else {
      Alert.alert('Product unavailable', 'This shop or product is no longer available on NearKart.');
    }
    setSharedProductRoute(null);
  }, [sharedProductRoute, shops]);

  // Buyer cart is saved locally so it survives app close/restart.
  // It is restored before persistence starts, preventing an empty initial state from overwriting it.
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const raw = await store.get('buyer_cart_v1');
        if (!alive) return;
        if (raw) {
          const saved = JSON.parse(raw);
          if (saved && typeof saved === 'object' && saved.shops && typeof saved.shops === 'object') {
            setCart(saved);
          }
        }
      } catch (e) {
        console.log('Saved cart restore error:', e);
      } finally {
        if (alive) setCartReady(true);
      }
    })();
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    if (!cartReady) return;
    if (cart && cart.shops && Object.keys(cart.shops).length) {
      store.set('buyer_cart_v1', JSON.stringify(cart));
    } else {
      store.del('buyer_cart_v1');
    }
  }, [cart, cartReady]);

  // Buyer saved lists are kept on this device; no distance or delivery logic is involved.
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [w, r] = await Promise.all([store.get('buyer_wishlist_v1'), store.get('buyer_recent_v1')]);
        if (!alive) return;
        const savedW = w ? JSON.parse(w) : [];
        const savedR = r ? JSON.parse(r) : [];
        setWishlist(Array.isArray(savedW) ? savedW : []);
        setRecentProducts(Array.isArray(savedR) ? savedR.slice(0, 20) : []);
      } catch (e) {
        if (alive) { setWishlist([]); setRecentProducts([]); }
      } finally {
        if (alive) setSavedListsReady(true);
      }
    })();
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    if (!savedListsReady) return;
    store.set('buyer_wishlist_v1', JSON.stringify(wishlist));
    store.set('buyer_recent_v1', JSON.stringify(recentProducts.slice(0, 20)));
  }, [wishlist, recentProducts, savedListsReady]);

  const toggleWishlist = (p) => {
    if (!p || !p.id) return;
    setWishlist((prev) => {
      const exists = prev.some((x) => String(x.id) === String(p.id));
      return exists ? prev.filter((x) => String(x.id) !== String(p.id)) : [{ ...p }, ...prev].slice(0, 100);
    });
  };

  // ---------- data ----------
  const loadData = useCallback(async (force = true) => {
    const cacheKey = 'buyer_market_data';
    const now = Date.now();
    if (!force) {
      try {
        const rawCache = await store.get(cacheKey);
        if (rawCache) {
          const cached = JSON.parse(rawCache);
          if (Array.isArray(cached.shops) && Array.isArray(cached.products)) {
            setShops(cached.shops);
            setProducts(await withVariantInventory(cached.products));
            setErr('');
            if (cached.savedAt && now - cached.savedAt < 60000) { setLoading(false); return; }
          }
        }
      } catch (e) { /* ignore invalid local cache */ }
    }
    setLoading(true);
    try {
      const list = unwrapList(await shopRpc('list'));
      const p = await api('/rest/v1/products?active=eq.true&select=*&order=created_at.desc&limit=1000');
      const namedProducts = await withVariantInventory(withShopNames(p, list));
      setShops(list);
      setProducts(namedProducts);
      setErr('');
      store.set(cacheKey, JSON.stringify({ shops: list, products: namedProducts, savedAt: Date.now() }));
    } catch (e) { setErr(errMsg(e)); }
    setLoading(false);
  }, []);

  const categorySignature = shopCategories.map((x) => 'S:' + String(x.id) + ':' + x.name + ':' + String(x.sort_order || 0)).join('|') + '|' + productCategories.map((x) => 'P:' + String(x.id) + ':' + x.name + ':' + String(x.sort_order || 0) + ':' + String(x.shop_category_id || '')).join('|');
  useEffect(() => {
    if (lastCategorySignature.current === null) { lastCategorySignature.current = categorySignature; return; }
    if (lastCategorySignature.current !== categorySignature) {
      lastCategorySignature.current = categorySignature;
      loadData(true);
    }
  }, [categorySignature, loadData]);

  const loadMyShop = async () => {
    setShopLoading(true); setShopErr('');
    try {
      let r = await shopRpc('mine');
      if (Array.isArray(r)) r = r[0];
      setMyShop(r && r.id ? r : null);
    } catch (e) { setShopErr(errMsg(e)); setMyShop(null); }
    setShopLoading(false);
  };
  useEffect(() => { if (session && role === 'seller') loadMyShop(); }, [categorySignature, session, role]);

  // ---------- session ----------
  const clearUser = () => {
    setSession(null); setRole('buyer'); setMyShop(null); setShopErr('');
    setProfile(EMPTY_PROFILE); setCart(null);
    setPage(null); setShopSel(null); setFocusId(null); setDone(null); setTab('home');
  };
  const logout = () => {
    const tok = SESSION && SESSION.token;
    if (tok) raw('/auth/v1/logout', { method: 'POST' }, tok).catch(() => {});
    SESSION = null; sessionStore.del();
    clearUser();
    loadData();
  };
  // role always comes from the database row (profiles.role); wantSeller only when the user came from the seller login
  const enterSession = async (sess, requestedRole, persist) => {
    SESSION = sess;
    if (persist) sessionStore.set(JSON.stringify(sess));
    let row = null;
    try { row = await fetchProfileRow(sess.uid); } catch (e) { row = null; }
    if (!SESSION) return;
    if (row) profKey.current = row.id === sess.uid ? 'id' : (row.user_id === sess.uid ? 'user_id' : 'id');
    setSession(SESSION);
    setProfile({
      name: (row && row.name) || '',
      phone: (row && row.phone) || '',
      address: (row && row.address) || '',
      pincode: (row && row.pincode) || '',
    });
    const seller = (row && row.role === 'seller') || requestedRole === 'seller';
    const rider = (row && row.role === 'rider') || requestedRole === 'rider';
    setRole(seller ? 'seller' : rider ? 'rider' : 'buyer');
    if (!seller && !rider && persist) {
      const seenTrust = await store.get('buyer_first_login_trust_v1');
      if (!seenTrust) setShowFirstLoginTrust(true);
    }
    // Register the device for remote pushes before shop bootstrap. A slow or
    // failing shop load must never prevent seller order-alert registration.
    registerPushToken().catch((e) => console.warn('[NearKart] Push token registration failed:', e?.message || e));
    if (seller) await loadMyShop();
  };
  const onSession = async (sess) => {
    await enterSession(sess, authRole, true);
    setAuthRole(null);
  };

  // Re-register on every authenticated session and whenever Android returns
  // the app to the foreground. This repairs missing/stale seller device tokens.
  useEffect(() => {
    if (!session?.uid) return;
    registerPushToken().catch((e) => console.warn('[NearKart] Push token registration failed:', e?.message || e));
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active' && SESSION?.uid) {
        registerPushToken().catch((e) => console.warn('[NearKart] Push token refresh failed:', e?.message || e));
      }
    });
    return () => subscription.remove();
  }, [session?.uid]);

  // ---------- startup ----------
  useEffect(() => {
    ON_EXPIRED = () => { clearUser(); };
    if (Notif && Notif.setNotificationHandler) {
      try {
        Notif.setNotificationHandler({
          handleNotification: async () => ({
            shouldShowAlert: true, shouldShowBanner: true, shouldShowList: true,
            shouldPlaySound: true, shouldSetBadge: false,
          }),
        });
      } catch (e) { /* notifications are optional */ }
    }
    const boot = async () => {
      // saved language (default English). The language screen is never shown at launch.
      const sl = await store.get('lang');
      if (sl && TR[sl]) { LANG = sl; setLangState(sl); }
      const sloc = await store.get('loc');
      if (sloc) { try { setLoc(JSON.parse(sloc)); } catch (e) { /* ignore broken saved location */ } }
      try { await loadProductCategories(); } catch (e) { console.log('Category load error:', e); }
      await loadCategoryUnitOptions();
      loadData(false);
      const ss = await sessionStore.get();
      if (ss) {
        let sess = null;
        try { sess = JSON.parse(ss); } catch (e) { sess = null; }
        if (sess && sess.token && sess.uid) {
          SESSION = sess;
          try { await enterSession(sess, false, false); } catch (e) { /* session kept, user can retry */ }
        }
      }
    };
    boot().finally(() => setStartupReady(true));
    return () => { ON_EXPIRED = null; };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => { loadProductCategories().catch((e) => console.log('Category refresh error:', e)); }, 30000);
    return () => clearInterval(timer);
  }, [loadProductCategories]);

  // ---------- password reset deep link ----------
  useEffect(() => {
    if (!ExLink || typeof ExLink.getInitialURL !== 'function') return undefined;
    const handle = async (url) => {
      if (!url || url.indexOf('reset-password') < 0 || lastUrl.current === url) return;
      lastUrl.current = url;
      try {
        const qp = (ExLink.parse(url).queryParams) || {};
        const hp = {};
        (url.indexOf('#') >= 0 ? url.split('#')[1] : '').split('&').forEach((kv) => {
          const i = kv.indexOf('=');
          if (i > 0) hp[kv.slice(0, i)] = decodeURIComponent(kv.slice(i + 1));
        });
        if (qp.error_description || hp.error_description) {
          Alert.alert('Password reset', String(qp.error_description || hp.error_description).replace(/\+/g, ' '));
          return;
        }
        if (hp.access_token) { setRecovery({ access_token: hp.access_token }); return; }
        if (qp.code) {
          const verifier = await loadVerifier();
          if (!verifier) { Alert.alert('Password reset', 'This reset link has expired. Please request a new one.'); return; }
          const j = await raw('/auth/v1/token?grant_type=pkce', {
            method: 'POST', body: { auth_code: String(qp.code), code_verifier: verifier },
          });
          if (!j || !j.access_token) throw new Error('Reset link is invalid. Please request a new one.');
          await clearVerifier();
          setRecovery({ access_token: j.access_token });
        }
      } catch (e) { Alert.alert('Password reset', authErrMsg(e)); }
    };
    ExLink.getInitialURL().then(handle).catch(() => {});
    const sub = typeof ExLink.addEventListener === 'function' ? ExLink.addEventListener('url', (ev) => handle(ev && ev.url)) : null;
    return () => { if (sub && sub.remove) sub.remove(); };
  }, []);

  // ---------- small handlers ----------
  const changeLang = (l) => {
    LANG = l; setLangState(l); store.set('lang', l); setShowLang(false);
  };
  const onLang = (k) => { if (k === 'pick') setShowLang(true); else changeLang(k); };
  const saveLoc = (l) => { setLoc(l); store.set('loc', JSON.stringify(l)); setLocOpen(false); if (SESSION && role === 'buyer' && l && /^\d{6}$/.test(String(l.pincode || ''))) saveProfile({ ...profile, pincode: String(l.pincode) }); };
  const needLogin = () => setAuthRole('buyer');
  const pick = (k) => { setDone(null); setPage(null); setShopSel(null); setFocusId(null); setTab(k); };
  const openShop = (x, categoryFilter = null) => { setPage(null); setFocusId(null); setShopCategoryFilter(categoryFilter || null); setShopSel(x); };
  const openProduct = (p) => {
    const sh = shops.find((x) => String(x.id) === String(p.shop_id));
    if (!sh) return;
    setRecentProducts((prev) => [{ ...p }, ...prev.filter((x) => String(x.id) !== String(p.id))].slice(0, 20));
    setPage(null); setShopCategoryFilter(null); setFocusId(p.id); setShopSel(sh);
  };
  useEffect(() => {
    if (!Notif || role !== 'buyer') return undefined;
    const handleResponse = (response) => {
      const req = response?.notification?.request;
      const id = req?.identifier || '';
      if (id && lastPushResponse.current === id) return;
      if (id) lastPushResponse.current = id;
      const data = req?.content?.data || {};
      if (data.order_id) { setPage(null); setTab('orders'); }
      else if (data.product_id) { const product = products.find((x) => String(x.id) === String(data.product_id)); if (product) openProduct(product); }
      else if (data.shop_id) { const shop = shops.find((x) => String(x.id) === String(data.shop_id)); if (shop) openShop(shop); else setPage('notif'); }
      else setPage('notif');
    };
    const sub = Notif.addNotificationResponseReceivedListener(handleResponse);
    Notif.getLastNotificationResponseAsync?.().then((response) => { if (response) handleResponse(response); Notif.clearLastNotificationResponseAsync?.().catch(() => {}); }).catch(() => {});
    return () => sub?.remove?.();
  }, [role, session?.uid, shops, products]);

  const openCat = (c) => {
    setDone(null);
    setPage(null);
    setShopSel(null);
    setFocusId(null);
    setCatInit(c);
    setTab('cats');
  };

  // Multi-shop saved cart: keep each shop's products in its own group.
  const addToCart = (shop, p, qty) => {
    setCart((prev) => {
      const groups = { ...((prev && prev.shops) || {}) };
      const oldGroup = groups[shop.id] || { shop, items: {} };
      const key = p.variant_id ? String(p.id) + '::' + String(p.variant_id) : String(p.id);
      groups[shop.id] = { shop, items: { ...oldGroup.items, [key]: { p, qty, cartKey: key } } };
      return { shops: groups, activeShopId: shop.id };
    });
  };

  const reorder = async (o) => {
    const lines = (o.order_items || []).filter((i) => i.product_id);
    const ids = [...new Set(lines.map((i) => i.product_id))].join(',');
    const none = () => Alert.alert(trs('Reorder'), trs('Products not available'));
    if (!ids) { none(); return; }
    try {
      const fresh = (await api('/rest/v1/products?id=in.(' + ids + ')&active=eq.true&select=*')) || [];
      const variantIds = [...new Set(lines.filter(i => i.variant_id).map(i => i.variant_id))];
      const freshVariants = variantIds.length ? (await api('/rest/v1/product_variants?id=in.(' + variantIds.join(',') + ')&active=eq.true&select=*')) || [] : [];
      const items = {};
      lines.forEach((i) => {
        const base = fresh.find((x) => x.id === i.product_id);
        if (!base) return;
        if (i.variant_id) {
          const v = freshVariants.find(x => String(x.id) === String(i.variant_id));
          if (v && Number(v.online_qty) > 0) {
            const p = { ...base, price: Number(v.price), original_price: v.original_price, unit: v.unit || base.unit,
              online_qty: Number(v.online_qty), variant_id: v.id, variant_label: v.variant_label, variant_attributes: v.attributes };
            const key = String(base.id) + '::' + String(v.id);
            items[key] = { p, qty: Math.min(Number(i.qty), Number(v.online_qty)), cartKey: key };
          }
        } else if (Number(base.online_qty) > 0) {
          items[base.id] = { p: base, qty: Math.min(Number(i.qty), Number(base.online_qty)), cartKey: base.id };
        }
      });
      const sid = o.shop_id || (fresh[0] && fresh[0].shop_id);
      const shop = shops.find((x) => x.id === sid);
      if (!Object.keys(items).length || !shop) { none(); return; }
      setCart((prev) => ({ shops: { ...((prev && prev.shops) || {}), [shop.id]: { shop, items } }, activeShopId: shop.id }));
      pick('cart');
    } catch (e) { Alert.alert(trs('Reorder'), errMsg(e)); }
  };

  // saves name / phone / address on the buyer's own profiles row (role is never sent)
  const saveProfile = async (d) => {
    const clean = { name: (d.name || '').trim(), phone: (d.phone || '').trim(), address: (d.address || '').trim(), pincode: String(d.pincode || '').replace(/\D/g, '').slice(0, 6) };
    setProfile(clean);
    if (!SESSION) return '';
    try {
      const upd = await api('/rest/v1/profiles?' + profKey.current + '=eq.' + SESSION.uid, {
        method: 'PATCH', prefer: 'return=representation', body: clean,
      });
      if (Array.isArray(upd) && upd.length === 0) {
        await api('/rest/v1/profiles?on_conflict=id', {
          method: 'POST', prefer: 'resolution=merge-duplicates,return=minimal', body: { id: SESSION.uid, ...clean },
        });
      }
      return '';
    } catch (e) { return errMsg(e); }
  };
  const syncProfile = () => { if (SESSION && role === 'buyer') saveProfile(profile); };
  const onOrderDone = (d) => { setCart((prev) => { const groups = { ...((prev && prev.shops) || {}) }; delete groups[d.shop.id]; const ids = Object.keys(groups); return ids.length ? { shops: groups, activeShopId: ids[0] } : null; }); setDone(d); loadData(); };

  // ======================================================================
  // RENDER
  // ======================================================================

  // language screen: only when the user taps Language inside Profile (or seller More)
  // Start the brand animation immediately; boot continues in parallel. Home waits for both.
  if (!splashFinished || !startupReady) return <StartupBrandSplash start={true} onFinish={() => setSplashFinished(true)} />;

  if (showLang) {
    return (
      <AppScaffold backgroundColor={DARK} topBackgroundColor={DARK} bottomInset>
        <LangScreen current={lang} onPick={changeLang} onClose={() => setShowLang(false)} />
      </AppScaffold>
    );
  }

  if (recovery) {
    return (
      <AppScaffold backgroundColor={BG} topBackgroundColor={BG} bottomInset>
        <ResetPassword recovery={recovery} onDone={() => { setRecovery(null); setAuthRole('buyer'); }} />
      </AppScaffold>
    );
  }

  if (authRole) {
    return (
      <AppScaffold backgroundColor={BG} topBackgroundColor={BLUE} bottomInset>
        <AuthScreen role={authRole} onSession={onSession} onClose={() => setAuthRole(null)} />
      </AppScaffold>
    );
  }

  // ---------- delivery partner ----------
  if (session && role === 'rider') {
    return (
      <AppScaffold backgroundColor={BG} topBackgroundColor={BG} bottomInset>
        <RiderHome session={session} onLogout={logout} />
      </AppScaffold>
    );
  }

  // ---------- seller (Partner Hub) ----------
  if (session && role === 'seller') {
    let sbody;
    if (shopLoading) {
      sbody = <ScrollView style={{ flex: 1, backgroundColor: BG }}><SkeletonRows count={6} compact /></ScrollView>;
    } else if (myShop) {
      sbody = <SellerApp shop={myShop} setShop={setMyShop} lang={lang} onLang={onLang} onLogout={logout} categoryVersion={categorySignature} />;
    } else {
      sbody = <SellerSetupScreen defaultArea={loc && loc.area ? loc.area : ''} onCreated={(sh) => setMyShop(sh)}
        onLogout={logout} loadErr={shopErr} />;
    }
    return (
      <AppScaffold backgroundColor={BG} topBackgroundColor={T.color.header || BG} bottomInset={!myShop}>
        {sbody}
      </AppScaffold>
    );
  }

  // ---------- buyer ----------
  const cartCount = cart && cart.shops ? Object.values(cart.shops).reduce((n, g) => n + Object.keys((g && g.items) || {}).length, 0) : 0;
  const offerCount = shops.filter(isOfferLive).length;
  let body = null;
  if (done) {
    body = <Success done={done} onTrack={() => { setDone(null); setTab('orders'); }}
      onHome={() => { setDone(null); setTab('home'); }} />;
  } else if (page === 'notif') {
    body = <BuyerNotifications session={session} shops={shops} products={products} needLogin={needLogin}
      onShop={openShop} onProduct={openProduct} onOrders={() => pick('orders')} onBack={() => setPage(null)} />;
  } else if (page === 'khata') {
    body = <BuyerKhata session={session} onBack={() => setPage(null)} />;
  } else if (page === 'deleteAccount') {
    body = <DeleteAccountPage onBack={() => setPage(null)} onDeleted={logout} />;
  } else if (page === 'support') {
    body = <SupportPage onBack={() => setPage(null)} />;
  } else if (page === 'privacy') {
    body = <PrivacyPolicyPage onBack={() => setPage(null)} />;
  } else if (page === 'wishlist') {
    body = <BuyerSavedProducts title="My Wishlist" items={wishlist.map((p) => products.find((x) => String(x.id) === String(p.id)) || p)}
      onBack={() => setPage(null)} onProduct={openProduct} wishlistIds={wishlist.map((p) => String(p.id))} onToggleWishlist={toggleWishlist} />;
  } else if (page === 'recent') {
    body = <BuyerSavedProducts title="Recently Viewed" items={recentProducts.map((p) => products.find((x) => String(x.id) === String(p.id)) || p)}
      onBack={() => setPage(null)} onProduct={openProduct} wishlistIds={wishlist.map((p) => String(p.id))} onToggleWishlist={toggleWishlist} />;
  } else if (page === 'addr') {
    body = <AddressPage profile={profile} onSave={saveProfile} loc={loc} onLoc={() => setLocOpen(true)}
      onBack={() => setPage(null)} />;
  } else if (shopSel) {
    body = (
      <ShopScreenErrorBoundary key={String(shopSel.id || 'shop') + ':' + (focusId || '')}
        onBack={() => { setShopSel(null); setFocusId(null); }}>
        <ShopScreen shop={shopSel} focusId={focusId} categoryFilter={shopCategoryFilter} cart={cart}
          profile={profile} session={session} needLogin={needLogin} onAdd={addToCart}
          wishlistIds={wishlist.map((p) => String(p.id))} onToggleWishlist={toggleWishlist}
          onBack={() => { setShopSel(null); setShopCategoryFilter(null); setFocusId(null); }}
          onCart={() => { setShopSel(null); setFocusId(null); setTab('cart'); }} />
      </ShopScreenErrorBoundary>
    );
  } else if (tab === 'home') {
    body = <Home categories={CATS} homeCategories={homeCategories} homeDesign={homeDesign} activeCategoryTab={activeCategoryTab} setActiveCategoryTab={setActiveCategoryTab} shops={shops} products={products} loading={loading} err={err} loc={loc}
      onLoc={() => setLocOpen(true)} onShop={(x) => openShop(x, activeCategoryTab === 'For You' ? null : activeCategoryTab)} onProduct={openProduct} onReload={loadData}
      onMenu={() => { setCatInit(null); pick('cats'); }} onBell={() => setPage('notif')} onProfile={() => pick('profile')}
      onCats={() => pick('cats')} onCat={openCat} bellCount={offerCount}
      recentProducts={recentProducts.map((p) => products.find((x) => String(x.id) === String(p.id)) || p)}
      wishlistProducts={wishlist.map((p) => products.find((x) => String(x.id) === String(p.id)) || p)}
      wishlistIds={wishlist.map((p) => String(p.id))} onToggleWishlist={toggleWishlist}
      onWishlist={(which) => setPage(which === 'recent' ? 'recent' : 'wishlist')} onAdd={addToCart} />;
  } else if (tab === 'cats') {
    body = <Categories categories={CATS} shops={shops} onShop={(shop, category) => openShop(shop, category === 'For You' ? null : category)} initial={catInit} clearInitial={() => setCatInit(null)} loc={loc} />;
  } else if (tab === 'cart') {
    {
      const groups = cart && cart.shops ? cart.shops : {};
      const ids = Object.keys(groups);
      const activeId = cart && cart.activeShopId && groups[cart.activeShopId] ? cart.activeShopId : ids[0];
      const active = activeId ? groups[activeId] : null;
      const setActiveCart = (next) => setCart((prev) => {
        const all = { ...((prev && prev.shops) || {}) };
        if (!next) delete all[activeId];
        else all[activeId] = next;
        const left = Object.keys(all);
        return left.length ? { shops: all, activeShopId: left.includes(activeId) ? activeId : left[0] } : null;
      });
      body = <CartScreen cart={active || null} setCart={setActiveCart} session={session} needLogin={needLogin} onDone={onOrderDone}
        profile={profile} setProfile={setProfile} syncProfile={syncProfile}
        shopGroups={ids.map((id) => groups[id])} onSelectShop={(id) => setCart((prev) => ({ ...prev, activeShopId: id }))} loc={loc} onLocFresh={saveLoc} onOpenLocation={() => setLocOpen(true)} />;
    }
  } else if (tab === 'orders') {
    body = <BuyerOrders session={session} needLogin={needLogin} onReorder={reorder} />;
  } else {
    body = <Profile session={session} needLogin={needLogin} onPartner={() => setAuthRole('seller')}
      onLogout={logout} onDelete={() => setPage('deleteAccount')} onOrders={() => pick('orders')} lang={lang} onLang={onLang} profile={profile}
      loc={loc} onLoc={() => setLocOpen(true)} onAddr={() => setPage('addr')}
      onSupport={() => setPage('support')} onNotif={() => setPage('notif')} onKhata={() => setPage('khata')}
      onPrivacy={() => setPage('privacy')} onWishlist={() => setPage('wishlist')} onRecent={() => setPage('recent')} />;
  }

  return (
    <AppScaffold backgroundColor={SURFACE} topBackgroundColor={tab === 'home' ? T.color.header : BG} bottomInset={!!done}>
      <View style={{ flex: 1, backgroundColor: BG }}>{body}</View>
      {!done && (
        <TabBar cur={tab} onPick={pick} tabs={[
          ['home', '🏠', 'Home'],
          ['cart', '🛒', 'Cart', cartCount > 0 ? cartCount : null],
          ['cats', '🗂️', 'Categories'],
          ['orders', '📦', 'Orders'],
          ['profile', '👤', 'Profile'],
        ]} bottomInset={insets.bottom} />
      )}
      {locOpen && <LocSheet loc={loc} onClose={() => setLocOpen(false)} onSave={saveLoc} />}
      {showFirstLoginTrust && <FirstLoginTrustModal lang={lang} onContinue={() => { store.set('buyer_first_login_trust_v1', '1'); setShowFirstLoginTrust(false); }} />}
      <ProfessionalDialog dialog={appDialog} onClose={() => setAppDialog(null)} />
    </AppScaffold>
  );
}

function App() {
  return (
    <SafeAreaProvider>
      <AppContent />
    </SafeAreaProvider>
  );
}

export default App;

// ======================================================================
// STYLES
// ======================================================================
const s = StyleSheet.create({
  btn: { backgroundColor: BLUE, borderRadius: 15, paddingVertical: 13, paddingHorizontal: 17,
    alignItems: 'center', justifyContent: 'center', minHeight: 48, shadowColor: BLUE, shadowOpacity: 0.28, shadowRadius: 12, shadowOffset: { width: 0, height: 4 }, elevation: 4 },
  btnS: { paddingVertical: 9, paddingHorizontal: 13, minHeight: T.tapTarget, borderRadius: T.radius.sm },
  btnO: { backgroundColor: SURFACE, borderWidth: 1.5, borderColor: BLUE },
  btnR: { backgroundColor: SURFACE, borderWidth: 1.5, borderColor: RED },
  btnT: { color: '#fff', fontWeight: '800', fontSize: 15 },
  label: { fontSize: 12, color: MUTE, fontWeight: '700', marginBottom: 4 },
  input: { borderWidth: 1, borderColor: LINE, backgroundColor: SURFACE, borderRadius: 14, paddingHorizontal: 14,
    paddingVertical: 12, fontSize: 15, color: INK, marginBottom: 8 },
  chip: { paddingHorizontal: 14, paddingVertical: 9, borderRadius: 20, backgroundColor: SURFACE, borderWidth: 1,
    borderColor: LINE, marginRight: 8, marginBottom: 8 },
  chipOn: { backgroundColor: BLUE, borderColor: BLUE },
  tag: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 10, fontSize: 12, fontWeight: '700',
    overflow: 'hidden', alignSelf: 'flex-start' },
  tagS: { fontSize: 10, paddingHorizontal: 6, paddingVertical: 2 },
  msg: { padding: 12, borderRadius: 12, marginVertical: 6 },
  head: { backgroundColor: T.color.header, paddingTop: 14,
    paddingHorizontal: 17, paddingBottom: 19, borderBottomLeftRadius: 22, borderBottomRightRadius: 22 },
  headT: { color: '#fff', fontSize: 24, fontWeight: '800', marginTop: 8 },
  rowB: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  card: { backgroundColor: SURFACE, borderRadius: 20, borderWidth: 1, borderColor: LINE, padding: 15,
    marginHorizontal: 14, marginTop: 13, shadowColor: '#020817', shadowOpacity: 0.24, shadowRadius: 12, shadowOffset: { width: 0, height: 4 }, elevation: 3 },
  h: { fontSize: 17, fontWeight: '800', color: INK, marginBottom: 8 },
  sub: { fontSize: 12.5, color: MUTE },
  shopN: { fontSize: 16, fontWeight: '800', color: INK },
  link: { color: BLUE, fontWeight: '700' },
  empty: { textAlign: 'center', color: MUTE, padding: 24, fontSize: 15 },
  price: { fontWeight: '800', color: INK, fontSize: 15 },
  offer: { color: ORANGE, fontWeight: '700', marginTop: 4, fontSize: 12 },
  shopCard: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: SURFACE, borderRadius: 19,
    borderWidth: 1, borderColor: LINE, padding: 13, marginBottom: 11, shadowColor: '#020817', shadowOpacity: 0.22, shadowRadius: 10, shadowOffset: { width: 0, height: 3 }, elevation: 3 },
  mini: { width: '48.5%', backgroundColor: SURFACE, borderRadius: 18, borderWidth: 1, borderColor: LINE,
    padding: 11, marginBottom: 11 },
  miniN: { fontSize: 14, fontWeight: '800', color: INK },
  arrow: { width: 26, height: 26, borderRadius: 13, backgroundColor: '#e8f0ff', alignItems: 'center',
    justifyContent: 'center' },
  pcard: { width: '48.5%', backgroundColor: SURFACE, borderRadius: 16, borderWidth: 1, borderColor: LINE,
    padding: 12, marginHorizontal: 0, marginBottom: 12, shadowColor: '#0b1b35', shadowOpacity: 0.12, shadowRadius: 8, shadowOffset: { width: 0, height: 3 }, elevation: 3 },
  tile: { width: '23%', paddingVertical: 12, borderRadius: 16, alignItems: 'center', marginBottom: 10 },
  tileT: { fontSize: 11, fontWeight: '700', color: INK, marginTop: 4 },
  banner: { marginHorizontal: 14, marginTop: 12, backgroundColor: '#103d58', borderWidth: 1, borderColor: '#1b8c91', flexDirection: 'row',
    alignItems: 'center', borderRadius: 20, padding: 18 },
  hello: { color: '#fff', fontSize: 22, fontWeight: '800', marginTop: 14 },
  searchRow: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#19365b', borderRadius: 14,
    paddingHorizontal: 12, marginTop: 14, gap: 8, height: 48 },
  searchIn: { flex: 1, fontSize: 14, color: INK, paddingVertical: 8 },
  avatarS: { width: 38, height: 38, borderRadius: 19, backgroundColor: 'rgba(255,255,255,0.2)',
    alignItems: 'center', justifyContent: 'center' },
  badge: { position: 'absolute', top: -6, right: -8, minWidth: 18, height: 18, borderRadius: 9,
    backgroundColor: RED, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 4 },
  badgeT: { color: '#fff', fontSize: 10, fontWeight: '800' },
  mic: { width: 46, height: 46, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  mrow: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 },
  mrowLine: { borderBottomWidth: 1, borderBottomColor: LINE },
  tileCard: { width: '48.5%', backgroundColor: SURFACE, borderRadius: 18, borderWidth: 1, padding: 14,
    marginBottom: 10 },
  camBadge: { position: 'absolute', right: -4, bottom: -4, width: 26, height: 26, borderRadius: 13,
    backgroundColor: SURFACE, borderWidth: 1, borderColor: LINE, alignItems: 'center', justifyContent: 'center' },
  overlay: { flex: 1, backgroundColor: 'rgba(10,20,50,0.45)', justifyContent: 'flex-end' },
  sheet: { backgroundColor: SURFACE, borderTopLeftRadius: 26, borderTopRightRadius: 26, padding: 19,
    paddingBottom: 30, maxHeight: '90%' },
  grab: { width: 44, height: 5, borderRadius: 3, backgroundColor: '#cfd6e4', alignSelf: 'center',
    marginBottom: 12 },
  totalBox: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    backgroundColor: BG, borderRadius: 14, padding: 12, marginVertical: 12 },
  prow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 8 },
  cartBar: { position: 'absolute', left: 14, right: 14, bottom: 12, backgroundColor: GREEN, borderRadius: 16,
    padding: 14, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  cartBarT: { color: '#fff', fontWeight: '800' },
  okOuter: { width: 110, height: 110, borderRadius: 55, backgroundColor: '#123f50', borderWidth: 1, borderColor: '#1e9c91', alignItems: 'center',
    justifyContent: 'center' },
  okInner: { width: 80, height: 80, borderRadius: 40, backgroundColor: GREEN, alignItems: 'center',
    justifyContent: 'center', shadowColor: GREEN, shadowOpacity: 0.55, shadowRadius: 16, shadowOffset: { width: 0, height: 0 }, elevation: 8 },
  dot: { width: 22, height: 22, borderRadius: 11, borderWidth: 2, borderColor: '#cfd6e4', backgroundColor: SURFACE,
    alignItems: 'center', justifyContent: 'center' },
  sdot: { width: 22, height: 22, borderRadius: 11, borderWidth: 2, borderColor: '#cfd6e4',
    backgroundColor: SURFACE, alignItems: 'center', justifyContent: 'center' },
  abtn: { width: '48.5%', flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6,
    paddingVertical: 12, borderRadius: 14, borderWidth: 1.5, marginBottom: 10 },
  adPhotoButton: { borderWidth: 1, borderColor: '#d7c5ee', borderStyle: 'dashed',
    borderRadius: 13, padding: 14, alignItems: 'center', marginTop: 8, marginBottom: 10, backgroundColor: SURFACE },
  adPhotoButtonText: { color: PINK, fontSize: 13, fontWeight: '800', textAlign: 'center' },
  adPreview: { width: '100%', height: 170, borderRadius: 14, backgroundColor: SURFACE, marginTop: 8, marginBottom: 8 },
  adBox: { backgroundColor: BLUE, borderRadius: 14, padding: 14, marginVertical: 10 },
  billRow: { flexDirection: 'row', alignItems: 'center', marginTop: 12, paddingTop: 12, borderTopWidth: 1,
    borderTopColor: LINE },
  thead: { flexDirection: 'row', paddingBottom: 8, borderBottomWidth: 1, borderBottomColor: LINE },
  th: { fontSize: 11, fontWeight: '800', color: MUTE },
  trow: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 10, borderBottomWidth: 1,
    borderBottomColor: LINE },
  pill: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 16 },
  sec: { marginHorizontal: 14, marginTop: 14, marginBottom: 6 },
  alertBar: { backgroundColor: ORANGE, padding: 12, flexDirection: 'row', justifyContent: 'space-between',
    alignItems: 'center' },
  tabbarOuter: { backgroundColor: BG, paddingHorizontal: 12, paddingTop: 8, paddingBottom: Platform.OS === 'android' ? 10 : 14 },
  tabbar: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#0a203e', borderWidth: 1,
    borderColor: LINE, borderRadius: 38, padding: 5, minHeight: 68 },
  tab: { flex: 1, alignItems: 'center', justifyContent: 'center', minHeight: 56, borderRadius: 30, paddingVertical: 5 },
  tabOn: { backgroundColor: '#174c70', borderWidth: 1, borderColor: '#20c5df' },
  tabIconWrap: { width: 34, height: 28, alignItems: 'center', justifyContent: 'center' },
  tabT: { fontSize: T.font.tab, color: MUTE, marginTop: 2 },
});
