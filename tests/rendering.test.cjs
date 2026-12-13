'use strict';

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const { resolve } = require('node:path');
const { chromium } = require('playwright');

const appUrl = 'https://tools.example.test/opora-tools/';
const assets = new Map([
    'assets/logo.svg', 'css/style.css', 'js/bitrix.js', 'js/messengers.js', 'js/crm.js',
    'js/whatsapp.js', 'js/telegram.js', 'js/phonecheck.js', 'js/app.js'
].map(file => [appUrl + file, resolve(__dirname, '..', file)]));

let browser;
before(async () => {
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome' });
});
after(async () => { await browser?.close(); });

async function openApp(t, options) {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    t.after(async () => {
        await page.close();
        assert.deepEqual(errors, []);
    });

    // Все интеграции заменены локальными ответами. Не обращаемся к порталу и API.
    await page.route('**/*', route => {
        const url = route.request().url();
        if (url === appUrl) return route.fulfill({ path: resolve(__dirname, '../index.html') });
        if (assets.has(url)) return route.fulfill({ path: assets.get(url) });
        if (url === 'https://api.bitrix24.com/api/v1/') return route.fulfill({ contentType: 'text/javascript', body: '' });
        if (url === 'https://chat.example.test/') return route.fulfill({ contentType: 'text/html', body: '<p>Chat</p>' });
        errors.push('Неожиданный сетевой запрос');
        return route.abort();
    });
    if (options) {
        await page.addInitScript(initial => {
            window.saved = {};
            window.placements = [];
            window.BX24 = {
                init: ready => ready(),
                placement: { info: () => ({ placement: 'DEFAULT', options: {} }) },
                appOption: {
                    get: key => JSON.stringify(initial[key]),
                    set: (key, value, done) => { window.saved[key] = JSON.parse(value); done(true); }
                },
                callMethod(method, params, done) {
                    if (method === 'placement.bind') {
                        window.placements.push({ name: params.PLACEMENT, handler: params.HANDLER });
                    }
                    done({ error: () => null, data: () => [] });
                }
            };
        }, options);
    }
    await page.goto(appUrl);
    return page;
}

test('Настройки сохраняют кавычки и спецсимволы, привязки лида и сделки работают', async t => {
    const value = 'ООО "Тест" <пример> &amp; партнёры';
    const page = await openApp(t, {
        green_api_checker_config: { whatsapp: { idInstance: '12', apiTokenInstance: value } },
        wazzup_iframe_config: { apiKey: value },
        phone_check_config: { apiUrl: 'https://phone.example.test', apiKey: value }
    });
    assert.equal(await page.locator('#checker-settings input').count(), 12);
    for (const selector of ['#cfg-whatsapp-token', '#cfg-wazzup-key', '#cfg-spravportal-key']) {
        assert.equal(await page.inputValue(selector), value);
    }
    assert.equal(await page.inputValue('#cfg-whatsapp-url'), '');
    const whatsapp = {
        idInstance: '34', apiTokenInstance: 'WhatsApp ' + value, apiUrl: 'https://wa.example.test'
    };
    const wazzup = { apiKey: 'Wazzup ' + value };
    const phone = { apiUrl: 'https://new-phone.example.test', apiKey: 'SpravPortal ' + value };
    await page.fill('#cfg-whatsapp-id', whatsapp.idInstance);
    await page.fill('#cfg-whatsapp-token', whatsapp.apiTokenInstance);
    await page.fill('#cfg-whatsapp-url', whatsapp.apiUrl);
    await page.fill('#cfg-wazzup-key', wazzup.apiKey);
    await page.fill('#cfg-spravportal-url', phone.apiUrl);
    await page.fill('#cfg-spravportal-key', phone.apiKey);
    await page.fill('#cfg-telegram-id', '42');
    await page.click('#btn-save-checker');
    const saved = await page.evaluate(() => window.saved);
    assert.deepEqual(saved.green_api_checker_config.whatsapp, whatsapp);
    assert.equal(saved.green_api_checker_config.telegram.idInstance, '42');
    assert.deepEqual(saved.wazzup_iframe_config, wazzup);
    assert.deepEqual(saved.phone_check_config, phone);
    await page.click('#btn-install-tab');
    assert.deepEqual(await page.evaluate(() => window.placements), [
        'CRM_LEAD_DETAIL_TAB', 'CRM_LEAD_DETAIL_TOOLBAR', 'CRM_DEAL_DETAIL_TAB', 'CRM_DEAL_DETAIL_TOOLBAR'
    ].map(name => ({ name, handler: appUrl + 'index.html' })));
});

test('Проверка телефона показывает текст и удаляет предыдущий результат', async t => {
    const page = await openApp(t);
    await page.evaluate(() => {
        Opora.PhoneCheck.enabled = () => true;
        Opora.PhoneCheck.check = async () => ({
            isSpam: true, categories: ['<b>Реклама</b>', 'Спам'], operator: 'A & B', region: '<i>Сибирь</i>'
        });
    });
    const box = page.locator('#phonecheck-result');
    await page.click('#btn-phonecheck');
    assert.equal(await box.locator('strong').textContent(), 'Спам-номер');
    assert.equal(await box.locator('.phonecheck-extra').textContent(), 'A & B · <i>Сибирь</i>');
    assert.match(await box.textContent(), /<b>Реклама<\/b>, Спам/);
    assert.equal(await box.locator('b, i').count(), 0);

    await page.evaluate(() => { Opora.PhoneCheck.check = async () => ({ isSpam: false }); });
    await page.click('#btn-phonecheck');
    assert.equal(await box.textContent(), 'Чисто — жалоб на номер нет');
    await page.evaluate(() => {
        Opora.PhoneCheck.check = async () => null;
        Opora.PhoneCheck.check.lastError = 'Ошибка <i>теста</i>';
    });
    await page.click('#btn-phonecheck');
    assert.equal(await box.textContent(), 'Ошибка <i>теста</i>');
    assert.equal(await box.locator('*').count(), 0);
});

test('Окно Wazzup принимает HTTPS, закрывается и используется повторно', async t => {
    const page = await openApp(t);
    await page.evaluate(() => {
        Opora.Messengers.wazzupEnabled = () => true;
        Opora.Messengers.getWazzupIframeUrl = async () => 'http://chat.example.test/';
    });
    await page.click('#btn-whatsapp');
    assert.equal(await page.locator('#wazzup-overlay').count(), 0);
    await page.evaluate(() => { Opora.Messengers.getWazzupIframeUrl = async () => 'https://chat.example.test/'; });
    for (const channel of ['telegram', 'max']) {
        await page.click('#btn-' + channel);
        await page.frameLocator('#wazzup-frame').getByText('Chat').waitFor();
        assert.equal(await page.locator('#wazzup-overlay').count(), 1);
        await page.click('#wazzup-close');
        assert.equal(await page.getAttribute('#wazzup-frame', 'src'), 'about:blank');
    }
});
