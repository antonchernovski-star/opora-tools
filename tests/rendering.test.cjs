'use strict';

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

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
        if (url.startsWith('file:')) return route.continue();
        if (url === 'https://api.bitrix24.com/api/v1/') return route.fulfill({ contentType: 'text/javascript', body: '' });
        if (url === 'https://chat.example.test/') return route.fulfill({ contentType: 'text/html', body: '<p>Chat</p>' });
        errors.push('Неожиданный сетевой запрос');
        return route.abort();
    });
    if (options) {
        await page.addInitScript(saved => {
            window.saved = saved;
            window.placements = [];
            window.BX24 = {
                init: ready => ready(),
                placement: { info: () => ({ placement: 'DEFAULT', options: {} }) },
                appOption: {
                    get: key => JSON.stringify(saved[key]),
                    set: (key, value, done) => { saved[key] = JSON.parse(value); done(true); }
                },
                callMethod(method, params, done) {
                    if (method === 'placement.bind') window.placements.push(params.PLACEMENT);
                    done({ error: () => null, data: () => [] });
                }
            };
        }, options);
    }
    await page.goto(pathToFileURL(resolve(__dirname, '../index.html')).href);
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
    await page.fill('#cfg-telegram-id', '42');
    await page.click('#btn-save-checker');
    const saved = await page.evaluate(() => window.saved);
    assert.equal(saved.green_api_checker_config.whatsapp.apiTokenInstance, value);
    assert.equal(saved.green_api_checker_config.telegram.idInstance, '42');
    assert.equal(saved.wazzup_iframe_config.apiKey, value);
    assert.equal(saved.phone_check_config.apiKey, value);
    await page.click('#btn-install-tab');
    assert.deepEqual(await page.evaluate(() => window.placements), [
        'CRM_LEAD_DETAIL_TAB', 'CRM_LEAD_DETAIL_TOOLBAR', 'CRM_DEAL_DETAIL_TAB', 'CRM_DEAL_DETAIL_TOOLBAR'
    ]);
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
