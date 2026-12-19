'use strict';

const utils = require('@iobroker/adapter-core');
const axios = require('axios');
const adapterName = require('./package.json').name.split('.').pop();

const userData = {
	diveraAPIToken: '',
	/** @type {any[]} */
	diveraMemberships: [],
};

const internalAlarmData = {
	alarmID: 0,
	alarmClosed: true,
	lastAlarmUpdate: 0,
	staleWarnedFor: 0,
};


const pollIntervalMinimumSeconds = 10;

const dataPoints = [{
	'id': 'alarm',
	'name': 'Alarm',
	'type': 'boolean',
	'role': 'indicator',
	'read': true,
	'write': false
},
{
	'id': 'title',
	'name': 'Einsatzstichwort',
	'type': 'string',
	'role': 'text',
	'read': true,
	'write': false
},
{
	'id': 'text',
	'name': 'Meldungstext',
	'type': 'string',
	'role': 'text',
	'read': true,
	'write': false
},
{
	'id': 'foreign_id',
	'name': 'Einsatznummer',
	'type': 'number',
	'role': 'text',
	'read': true,
	'write': false
},
{
	'id': 'divera_id',
	'name': 'Einsatz ID',
	'type': 'number',
	'role': 'text',
	'read': true,
	'write': false
},
{
	'id': 'address',
	'name': 'Adresse',
	'type': 'string',
	'role': 'text',
	'read': true,
	'write': false
},
{
	'id': 'lat',
	'name': 'Längengrad',
	'type': 'number',
	'role': 'text',
	'read': true,
	'write': false
},
{
	'id': 'lng',
	'name': 'Breitengrad',
	'type': 'number',
	'role': 'text',
	'read': true,
	'write': false
},
{
	'id': 'date',
	'name': 'Alarmierungszeit',
	'type': 'number',
	'role': 'date',
	'read': true,
	'write': false
},
{
	'id': 'priority',
	'name': 'Priorität/Sonderrechte',
	'type': 'boolean',
	'role': 'indicator',
	'read': true,
	'write': false
},
{
	'id': 'addressed_users',
	'name': 'Alarmierte Benutzer',
	'type': 'string',
	'role': 'text',
	'read': true,
	'write': false
},
{
	'id': 'addressed_groups',
	'name': 'Alarmierte Gruppen',
	'type': 'string',
	'role': 'text',
	'read': true,
	'write': false
},
{
	'id': 'addressed_vehicle',
	'name': 'Alarmierte Fahrzeuge',
	'type': 'string',
	'role': 'text',
	'read': true,
	'write': false
},
{
	'id': 'lastUpdate',
	'name': 'Letzte Aktualisierung',
	'type': 'number',
	'role': 'date',
	'read': true,
	'write': false
}];

class Divera247 extends utils.Adapter {

	constructor(options) {
		super({
			...options,
			name: adapterName,
		});

		this.refreshStateTimeout = null;
		this.availabilityWarned = false;
		this.pollIntervalSeconds = 30;

		this.on('ready', this.onReady.bind(this));
		this.on('unload', this.onUnload.bind(this));
	}

	async onReady() {
		this.setState('info.connection', false, true);

		// Generating DataPoints for this adapter
		for (const elm of dataPoints) {
			await this.setObjectNotExistsAsync(elm.id, {
				type: 'state',
				common: {
					name: elm.name,
					type: elm.type,
					role: elm.role,
					read: elm.read,
					write: elm.write
				},
				native: {},
			});
		}

		// The alarm tracking only lives in memory, the states survive a restart. Restore it from
		// them, otherwise an alarm that is still open in Divera (they stay open until closed or
		// archived) would look brand new after every restart and be reported as a new alarm.
		const knownAlarm = await this.getStateAsync('alarm');
		const knownAlarmId = await this.getStateAsync('divera_id');
		if (knownAlarm && knownAlarm.val === true && knownAlarmId && Number(knownAlarmId.val) > 0) {
			internalAlarmData.alarmID = Number(knownAlarmId.val);
			internalAlarmData.alarmClosed = false;
			internalAlarmData.lastAlarmUpdate = 0;
			this.log.info(`resuming alarm ${internalAlarmData.alarmID}, which was still active before the restart`);
		} else {
			// Initialise the states so they are never null (booleans default to false), like in 0.1.2
			await this.resetAlarmStates();
		}

		////////////////////////////////////////\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\
		const diveraLoginName = this.config.diveraUserLogin;
		const diveraLoginPassword = this.config.diveraLoginPassword;
		const diveraFilterOnlyAlarmsForMyUser = this.config.explizitUserAlarms;
		const diveraUserIdInput = this.config.diveraUserId;
		const diveraUserGroupInput = this.config.diveraAlarmGroup;

		const diveraUserIDs = diveraUserIdInput.replace(/\s/g, '').split(',');
		const diveraUserGroups = diveraUserGroupInput.replace(/\s/g, '').split(',');

		// Check if all values of diveraUserIDs are valid
		const userIDInputIsValid = this.uiFilterIsValid(diveraUserIDs)[0];

		// Check if all values of diveraUserGroups are valid
		const userGroupInputIsValid = this.uiFilterIsValid(diveraUserGroups)[0];

		// Poll interval in seconds (configurable like in 0.1.2), clamped to a sane minimum
		let pollIntervalSeconds = parseInt(String(this.config.pollInterval), 10);
		if (isNaN(pollIntervalSeconds) || pollIntervalSeconds < pollIntervalMinimumSeconds) {
			pollIntervalSeconds = pollIntervalMinimumSeconds;
		}
		this.pollIntervalSeconds = pollIntervalSeconds;

		// Startup logic from here. Login and API calls
		if (diveraLoginName && diveraLoginPassword && this.pollIntervalSeconds && userIDInputIsValid && userGroupInputIsValid) {
			if (await this.checkConnectionToApi(diveraLoginName, diveraLoginPassword)) {
				// Connected to API
				this.setState('info.connection', true, true);

				this.log.debug('Login passed');

				// Start repeating Call of the API
				this.getDataFromApiAndSetObjects(userData.diveraAPIToken, diveraFilterOnlyAlarmsForMyUser, diveraUserIDs, diveraUserGroups);
			} else {
				this.log.error('Login to API failed');
			}
		} else {
			this.log.warn('Adapter configuration is invalid');
		}
	}

	uiFilterIsValid(obj) {
		const valuesGiven = obj.length > 0;
		let valuesGivenAndValid = false;
		if (valuesGiven) {
			let allInputsValid = true;
			obj.forEach( (elm) => {
				isNaN(Number(elm)) ? allInputsValid = false : '';
			});
			valuesGivenAndValid = allInputsValid;
		}
		return [valuesGiven ? valuesGivenAndValid : true, valuesGiven];
	}

	/**
	 *	Function to login to the API
	 *	returns true / false
	 *	If successful, it is setting userData.diveraAPIToken and userData.diveraMemberships
	 *
	 * @param {string} diveraLoginName
	 * @param {string} diveraLoginPassword
	 */
	checkConnectionToApi(diveraLoginName, diveraLoginPassword) {
		// Calling and loggin in into the API V2
		// @ts-ignore
		return axios({
			method: 'post',
			baseURL: 'https://www.divera247.com/',
			url: '/api/v2/auth/login',
			timeout: 15000,
			data: {
				Login: {
					username: diveraLoginName,
					password: diveraLoginPassword,
					jwt: false
				}
			},
			responseType: 'json'
		}).then(
			(response) => {
				const responseBody = response.data;

				if (response.status == 200 && responseBody.success) {
					this.log.debug('Connected to API');
					userData.diveraAPIToken = responseBody.data.user.access_token;
					// 'ucr' may be returned as an array or as an object keyed by id - normalize to an array
					const ucr = responseBody.data.ucr;
					userData.diveraMemberships = Array.isArray(ucr) ? ucr : Object.values(ucr || {});
					this.log.debug('Divera Memberships: ' + JSON.stringify(userData.diveraMemberships));
					return true;
				} else {
					return false;
				}
			}
		).catch(
			(error) => {
				if (error.response) {
					// The request was made and the server responded with a error status code
					this.log.error('received error ' + error.response.status + ' response with content: ' + JSON.stringify(error.response.data));
					return false;
				} else if (error.request) {
					// The request was made but no response was received
					this.log.error(error.message);
					return false;
				} else {
					// Something happened in setting up the request that triggered an Error
					this.log.error(error.message);
					return false;
				}
			}
		);
	}

	/**
	 *	Function that calls the API and set the Object States
	 *
	 * @param {string} diveraAccessKey
	 * @param {boolean} diveraFilterOnlyAlarmsForMyUser
	 * @param {string[]} diveraUserIDs
	 * @param {string[]} diveraUserGroups
	 */
	async getDataFromApiAndSetObjects(diveraAccessKey, diveraFilterOnlyAlarmsForMyUser, diveraUserIDs, diveraUserGroups) {
		// Calling the pull/all endpoint - it works for all Divera versions (incl. FREE) and
		// returns alarms (data.alarm), the unit data and the monitor in a single request.
		// The dedicated /api/v2/alarms (CRUD) endpoint is forbidden (403) for FREE accounts.
		// @ts-ignore
		await axios({
			method: 'get',
			baseURL: 'https://www.divera247.com/',
			url: '/api/v2/pull/all?accesskey=' + diveraAccessKey,
			timeout: 15000,
			responseType: 'json'
		}).then(
			async (response) => {
				const content = response.data;

				// If last request failed set info.connection true again
				// @ts-ignore
				this.getState('info.connection',  (err, state) => {
					// @ts-ignore
					if (state && !state.val) {
						this.setState('info.connection', true, true);
						this.log.debug('Reconnected to API');
					}
				});

				// Setting the update state
				this.setState('lastUpdate', { val: Date.now(), ack: true });

				// Work with the alarm that is really active: the most recent one that is not closed.
				// A closed alarm or an outdated/cached response must never revive an alarm.
				const alarmRoot = (content.data && content.data.alarm) ? content.data.alarm : null;
				const alarmContent = content.success ? this.findActiveAlarm(alarmRoot) : null;

				if (alarmContent) {
					// The Divera v2 API spells the field 'ucr_adressed' (single 'd'); older v1 endpoints used 'ucr_addressed'
					const alarmAddressedUsers = alarmContent.ucr_addressed || alarmContent.ucr_adressed || [];
					const isNewAlarm = internalAlarmData.alarmID != alarmContent.id;
					if (isNewAlarm || internalAlarmData.lastAlarmUpdate < Number(alarmContent.ts_update)) {
						if (isNewAlarm) {
							const alarmAgeMinutes = alarmContent.date ? Math.round((Date.now() / 1000 - Number(alarmContent.date)) / 60) : -1;
							this.log.info(`new alarm ${alarmContent.id} '${alarmContent.title}', alarm time ${alarmAgeMinutes} minutes ago`);
						} else {
							this.log.debug(`alarm ${alarmContent.id} was updated`);
						}
						this.log.debug('Received data from Divera-API: ' + JSON.stringify(content));

						// Setting internal variables for later checkes
						internalAlarmData.alarmID = alarmContent.id;
						internalAlarmData.alarmClosed = false;
						internalAlarmData.lastAlarmUpdate = Number(alarmContent.ts_update) || 0;

						// Checking UI Input filter and trigger update the states
						if (diveraFilterOnlyAlarmsForMyUser) {
							for (const elm of userData.diveraMemberships) {
								this.log.debug('checking if my user-id \'' + elm.id + '\' for \'' + elm.name + '\' is alarmed');
								if (alarmAddressedUsers.includes(parseInt(elm.id, 10))) {
									this.setAdapterStates(alarmContent);
									this.log.debug('my user is alarmed - states refreshed for the current alarm');
									break;
								} else {
									this.log.debug('user is not alarmed');
								}
							}
						} else if (diveraUserIDs.length > 0 && diveraUserIDs[0] != '') {
							for (const elm of diveraUserIDs) {
								this.log.debug('checking if user \'' + elm + '\' is alarmed');
								if (alarmAddressedUsers.includes(parseInt(elm, 10))) {
									this.setAdapterStates(alarmContent);
									this.log.debug('user is alarmed - states refreshed for the current alarm');
									break;
								} else {
									this.log.debug('user is not alarmed');
								}
							}
						} else if (diveraUserGroups.length > 0 && diveraUserGroups[0] != '') {
							for (const elm of diveraUserGroups) {
								this.log.debug('checking if group \'' + elm + '\' is alarmed');
								if (Array.isArray(alarmContent.group) && alarmContent.group.includes(parseInt(elm, 10))) {
									this.setAdapterStates(alarmContent);
									this.log.debug('group is alarmed - states refreshed for the current alarm');
									break;
								} else {
									this.log.debug('group is not alarmed');
								}
							}
						} else {
							this.log.debug('userID and group check skipped as of no userID or group is specified or my user was already alarmed');
							this.setAdapterStates(alarmContent);
							this.log.debug('states refreshed for the current alarm');
						}
					}
				} else if (content.success) {
					// No active alarm anymore (closed, archived or empty list) -> clear the states once
					if (!internalAlarmData.alarmClosed) {
						await this.resetAlarmStates();
						internalAlarmData.alarmClosed = true;
						// Remember how up to date the closed alarm was, so an outdated response cannot revive it
						const trackedAlarm = (alarmRoot && alarmRoot.items) ? alarmRoot.items[internalAlarmData.alarmID] : null;
						if (trackedAlarm && Number(trackedAlarm.ts_update) > internalAlarmData.lastAlarmUpdate) {
							internalAlarmData.lastAlarmUpdate = Number(trackedAlarm.ts_update);
						}
						this.log.info(`alarm ${internalAlarmData.alarmID} is over - alarm states reset`);
					}
				} else {
					this.log.warn('api content retrieval not successful');
				}

				// Optional: evaluate the personnel availability from the same pull/all response
				if (content.success && this.config.enableAvailability) {
					await this.processAvailability(content.data);
				}

				// Update the alarm response counts (who answered with which status) every poll
				if (content.success && this.config.enableResponses) {
					await this.processAlarmResponses(content.data && content.data.alarm, content.data && content.data.cluster);
				}

				// Vehicle status (FMS) from the same pull/all response
				if (content.success) {
					await this.processVehicles(content.data && content.data.cluster);
				}
			}
		).catch(
			(error) => {
				if (error.response) {
					// The request was made and the server responded with a error status code
					if (error.response.status == 403) {
						this.log.error('API request forbidden (403) - the accesskey is missing the required permission for this endpoint');
						this.setState('info.connection', false, true);
					} else {
						this.log.warn('received error ' + error.response.status + ' response with content: ' + JSON.stringify(error.response.data));
						this.setState('info.connection', false, true);
					}
				} else if (error.request) {
					// The request was made but no response was received
					this.log.error(error.message);
					this.setState('info.connection', false, true);
				} else {
					// Something happened in setting up the request that triggered an Error
					this.log.error(error.message);
					this.setState('info.connection', false, true);
				}
			}
		);


		// Timeout and self call handling
		this.refreshStateTimeout = this.refreshStateTimeout || setTimeout(() => {
			this.refreshStateTimeout = null;
			this.getDataFromApiAndSetObjects(diveraAccessKey, diveraFilterOnlyAlarmsForMyUser, diveraUserIDs, diveraUserGroups);
		}, this.pollIntervalSeconds * 1000);
	}

	// Function to set satates
	/**
	 * @param {{ title: string; text: string; foreign_id: number; id: number; address: string; lat: number; lng: number; date: number; priority: boolean; ucr_addressed?: number[]; ucr_adressed?: number[]; group: number[]; vehicle: string[]; }} alarmData
	 */
	setAdapterStates(alarmData) {
		// The Divera v2 API spells the field 'ucr_adressed' (single 'd'); older v1 endpoints used 'ucr_addressed'
		const addressedUsers = alarmData.ucr_addressed || alarmData.ucr_adressed || [];
		const addressedGroups = Array.isArray(alarmData.group) ? alarmData.group : [];
		const addressedVehicles = Array.isArray(alarmData.vehicle) ? alarmData.vehicle : [];

		this.setStateChangedAsync('title', { val: alarmData.title, ack: true });
		this.setStateChangedAsync('text', { val: alarmData.text, ack: true });
		this.setStateChangedAsync('foreign_id', { val: Number(alarmData.foreign_id), ack: true });
		this.setStateChangedAsync('divera_id', { val: Number(alarmData.id), ack: true });
		this.setStateChangedAsync('address', { val: alarmData.address, ack: true });
		this.setStateChangedAsync('lat', { val: Number(alarmData.lat), ack: true });
		this.setStateChangedAsync('lng', { val: Number(alarmData.lng), ack: true });
		this.setStateChangedAsync('date', { val: Number(alarmData.date)*1000, ack: true });
		this.setStateChangedAsync('priority', { val: alarmData.priority, ack: true });
		this.setStateChangedAsync('addressed_users', { val: addressedUsers.join(), ack: true });
		this.setStateChangedAsync('addressed_groups', { val: addressedGroups.join(), ack: true });
		this.setStateChangedAsync('addressed_vehicle', { val: addressedVehicles.join(), ack: true });
		this.setStateChangedAsync('alarm', { val: true, ack: true });
	}

	/**
	 *	Sanitize a free text into a valid ioBroker object-id part (ascii word characters only)
	 *
	 * @param {string} text
	 */
	sanitizeId(text) {
		return String(text || '')
			.replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
			.replace(/Ä/g, 'Ae').replace(/Ö/g, 'Oe').replace(/Ü/g, 'Ue')
			.replace(/[^A-Za-z0-9_]/g, '_')
			.replace(/_+/g, '_')
			.replace(/^_+|_+$/g, '');
	}

	/**
	 *	Find the monitor representation that holds the current status per member (keyed by ucr-id)
	 *
	 * @param {Record<string, any>} monitor
	 * @param {Record<string, any>} consumer
	 */
	extractMemberStatusMap(monitor, consumer) {
		const consumerIds = Object.keys(consumer || {}).map((k) => parseInt(k, 10));
		for (const key of Object.keys(monitor || {})) {
			const rep = monitor[key];
			if (rep && typeof rep === 'object' && !Array.isArray(rep)) {
				const sampleKey = Object.keys(rep)[0];
				const sample = sampleKey !== undefined ? rep[sampleKey] : undefined;
				if (sample && typeof sample === 'object' && typeof sample.status === 'number' &&
					consumerIds.includes(parseInt(sampleKey, 10))) {
					return rep;
				}
			}
		}
		return null;
	}

	/**
	 *	Resolve the user input (qualification id, shortname or name, comma separated) against the cluster qualifications
	 *
	 * @param {string} input
	 * @param {Record<string, any>} qualDefs
	 */
	resolveQualifications(input, qualDefs) {
		const tokens = String(input || '').split(',').map((s) => s.trim()).filter(Boolean);
		const result = [];
		for (const token of tokens) {
			const tl = token.toLowerCase();
			let matched = false;
			for (const id of Object.keys(qualDefs || {})) {
				const q = qualDefs[id];
				if (id === token || (q.shortname && q.shortname.toLowerCase() === tl) || (q.name && q.name.toLowerCase() === tl)) {
					const numId = parseInt(id, 10);
					if (!result.find((r) => r.id === numId)) {
						const key = this.sanitizeId(q.shortname || q.name) || ('q' + id);
						result.push({ id: numId, key: key, name: q.name || q.shortname || ('Qualifikation ' + id) });
					}
					matched = true;
					break;
				}
			}
			if (!matched) {
				this.log.warn('availability: qualification \'' + token + '\' not found in Divera cluster - ignored');
			}
		}
		return result;
	}

	/**
	 *	Fetch the unit data and count members per status and selected qualification into the availability.* tree
	 *
	 * @param {object} data
	 */
	async processAvailability(data) {
		if (!data) {
			return;
		}
		const cluster = data.cluster || {};
		const statuses = cluster.status || {};
		const statusSorting = (Array.isArray(cluster.statussorting) && cluster.statussorting.length) ? cluster.statussorting : Object.keys(statuses);
		const qualDefs = cluster.qualification || {};
		const consumer = cluster.consumer || {};

		const memberStatus = this.extractMemberStatusMap(data.monitor, consumer);
		if (!memberStatus) {
			if (!this.availabilityWarned) {
				this.log.warn('availability: no per-member monitor data available - does the used accesskey have monitor/management rights?');
				this.availabilityWarned = true;
			}
			return;
		}
		this.availabilityWarned = false;

		const selected = this.resolveQualifications(this.config.availabilityQualifications, qualDefs);

		// Count members per status (.all) and per selected qualification
		const counts = {};
		for (const sid of Object.keys(statuses)) {
			counts[sid] = { all: 0, quals: {} };
			for (const sel of selected) counts[sid].quals[sel.id] = 0;
		}
		for (const mid of Object.keys(consumer)) {
			const entry = memberStatus[mid];
			const st = entry && entry.status;
			if (st == null || !counts[st]) continue;
			counts[st].all++;
			const memberQuals = consumer[mid].qualifications || [];
			for (const sel of selected) {
				if (memberQuals.includes(sel.id)) counts[st].quals[sel.id]++;
			}
		}

		// Create / update the objects
		await this.setObjectNotExistsAsync('availability', {
			type: 'channel',
			common: { name: 'Personalverfügbarkeit' },
			native: {}
		});
		for (const sid of statusSorting) {
			const st = statuses[sid];
			if (!st) continue;
			const sKey = this.sanitizeId(st.name) || ('status_' + sid);
			const base = 'availability.' + sKey;
			await this.setObjectNotExistsAsync(base, {
				type: 'channel',
				common: { name: st.name },
				native: {}
			});
			await this.setObjectNotExistsAsync(base + '.all', {
				type: 'state',
				common: { name: 'Gesamt (' + st.name + ')', type: 'number', role: 'value', read: true, write: false },
				native: {}
			});
			this.setStateChangedAsync(base + '.all', { val: counts[sid].all, ack: true });
			for (const sel of selected) {
				await this.setObjectNotExistsAsync(base + '.' + sel.key, {
					type: 'state',
					common: { name: sel.name + ' (' + st.name + ')', type: 'number', role: 'value', read: true, write: false },
					native: {}
				});
				this.setStateChangedAsync(base + '.' + sel.key, { val: counts[sid].quals[sel.id], ack: true });
			}
		}
		await this.processMembers(consumer, memberStatus, statuses, qualDefs);
		this.log.debug('availability updated for ' + statusSorting.length + ' states and ' + selected.length + ' qualifications');
	}

	/**
	 * Writes the status of every member as JSON to availability.members, on every poll: the timestamp
	 * tells readers that the list is alive, a stale status must never silence an alarm.
	 * "since" comes from Divera; without a timestamp it is the moment the adapter saw the change.
	 * Errors are only logged, they must never disturb the alarm.
	 *
	 * @param {Record<string, any>} consumer
	 * @param {Record<string, any>} memberStatus
	 * @param {Record<string, any>} statuses
	 * @param {Record<string, any>} qualDefs
	 */
	async processMembers(consumer, memberStatus, statuses, qualDefs) {
		try {
			if (!this.members) {
				const old = await this.getStateAsync('availability.members');
				this.members = new Map(JSON.parse(String((old && old.val) || '[]')).map((m) => [m.name, m]));
				this.log.info('availability.members: fields per member from Divera: ' + Object.keys(Object.values(memberStatus)[0] || {}).join(', '));
			}
			const list = [];
			for (const [mid, person] of Object.entries(consumer)) {
				const entry = memberStatus[mid];
				const st = entry && statuses[entry.status];
				const name = [person.firstname, person.lastname].filter(Boolean).join(' ');
				if (!st || !name) {
					continue;
				}
				const status = this.sanitizeId(st.name) || ('status_' + entry.status);
				const ts = Number(entry.ts);
				const old = this.members.get(name);
				let since = ts ? (ts < 1e12 ? ts * 1000 : ts) : null;
				if (!since && old) {
					since = old.status === status ? old.since : Date.now();
				}
				// Short names like AGT, so that readers can filter without knowing the unit's ids
				const quals = (person.qualifications || []).map((id) => (qualDefs[id] && (qualDefs[id].shortname || qualDefs[id].name)) || String(id));
				list.push({ name, status, since, quals });
			}
			list.sort((a, b) => a.name.localeCompare(b.name, 'de'));
			this.members = new Map(list.map((m) => [m.name, m]));
			await this.setObjectNotExistsAsync('availability.members', {
				type: 'state',
				common: { name: 'Status je Person (JSON)', type: 'string', role: 'json', read: true, write: false },
				native: {}
			});
			await this.setStateAsync('availability.members', { val: JSON.stringify(list), ack: true });
		} catch (error) {
			this.log.warn('availability.members not processed: ' + (error && error.message));
		}
	}

	/**
	 *	Return the alarm that should be reported: the most recent one in the list that is not
	 *	closed. An alarm that was already handled as closed is only picked up again when Divera
	 *	really updated it since then, so an outdated or cached response cannot revive it.
	 *
	 * @param {object} alarmRoot data.alarm of the pull/all response
	 */
	findActiveAlarm(alarmRoot) {
		if (!alarmRoot || !alarmRoot.items || !Array.isArray(alarmRoot.sorting)) {
			return null;
		}
		// 'sorting' is ascending (oldest first), so walk it backwards
		for (let i = alarmRoot.sorting.length - 1; i >= 0; i--) {
			const candidate = alarmRoot.items[alarmRoot.sorting[i]];
			if (!candidate || candidate.closed) {
				continue;
			}
			if (internalAlarmData.alarmClosed && internalAlarmData.alarmID == candidate.id &&
				Number(candidate.ts_update) <= internalAlarmData.lastAlarmUpdate) {
				if (internalAlarmData.staleWarnedFor !== candidate.id) {
					internalAlarmData.staleWarnedFor = candidate.id;
					this.log.warn(`alarm ${candidate.id} is already over but is reported as open again without an update - ignoring this outdated response (Divera may be answering from its cache)`);
				}
				continue;
			}
			return candidate;
		}
		return null;
	}

	/**
	 *	Reset all alarm related states to their defaults (booleans to false, the rest to null).
	 *	Called at startup and whenever there is no active alarm anymore. lastUpdate is kept.
	 */
	async resetAlarmStates() {
		for (const elm of dataPoints) {
			if (elm.id === 'lastUpdate') {
				continue;
			}
			await this.setStateChangedAsync(elm.id, { val: (elm.type === 'boolean') ? false : null, ack: true });
		}
	}

	/**
	 *	Count the alarm responses (how many members chose each status) into the responses.* tree.
	 *	Uses ucr_answeredcount of the current (non-closed) alarm; clears to 0 when no alarm is active.
	 *
	 * @param {object} alarmRoot data.alarm of the pull/all response
	 * @param {object} cluster   data.cluster of the pull/all response
	 */
	async processAlarmResponses(alarmRoot, cluster) {
		cluster = cluster || {};
		const statuses = cluster.status || {};
		const statusSorting = (Array.isArray(cluster.statussorting) && cluster.statussorting.length) ? cluster.statussorting : Object.keys(statuses);
		if (!Object.keys(statuses).length) {
			return;
		}

		// Determine the current active (non-closed) alarm and its per-status answer counts
		let answeredCount = {};
		let recipients = 0;
		if (alarmRoot && alarmRoot.items && Array.isArray(alarmRoot.sorting) && alarmRoot.sorting.length > 0) {
			const current = alarmRoot.items[alarmRoot.sorting[alarmRoot.sorting.length - 1]];
			if (current && !current.closed) {
				answeredCount = current.ucr_answeredcount || {};
				recipients = Number(current.count_recipients) || 0;
			}
		}

		await this.setObjectNotExistsAsync('responses', {
			type: 'channel',
			common: { name: 'Alarm-Rückmeldungen' },
			native: {}
		});
		let totalAnswered = 0;
		for (const sid of statusSorting) {
			const st = statuses[sid];
			if (!st) {
				continue;
			}
			const key = this.sanitizeId(st.name) || ('status_' + sid);
			const cnt = Number(answeredCount[sid]) || 0;
			totalAnswered += cnt;
			await this.setObjectNotExistsAsync('responses.' + key, {
				type: 'state',
				common: { name: 'Rückmeldungen ' + st.name, type: 'number', role: 'value', read: true, write: false },
				native: {}
			});
			this.setStateChangedAsync('responses.' + key, { val: cnt, ack: true });
		}
		await this.setObjectNotExistsAsync('responses.answered_total', {
			type: 'state',
			common: { name: 'Rückmeldungen gesamt', type: 'number', role: 'value', read: true, write: false },
			native: {}
		});
		this.setStateChangedAsync('responses.answered_total', { val: totalAnswered, ack: true });
		await this.setObjectNotExistsAsync('responses.recipients', {
			type: 'state',
			common: { name: 'Empfänger', type: 'number', role: 'value', read: true, write: false },
			native: {}
		});
		this.setStateChangedAsync('responses.recipients', { val: recipients, ack: true });
	}

	/**
	 * Writes the FMS status of every vehicle of the unit to vehicles.<id>.* (only on real changes).
	 * Divera sends the status id 10 for FMS status 0. Errors are only logged, they must never disturb the alarm.
	 *
	 * @param {{vehicle?: Object<string, {name?: string, shortname?: string, fmsstatus_id?: number, fmsstatus_ts?: number}>}} [cluster]
	 */
	async processVehicles(cluster) {
		try {
			const vehicles = Object.entries((cluster && cluster.vehicle) || {});
			if (!vehicles.length) {
				return;
			}
			await this.setObjectNotExistsAsync('vehicles', { type: 'channel', common: { name: 'Fahrzeuge' }, native: {} });
			for (const [id, vehicle] of vehicles) {
				const base = 'vehicles.' + this.sanitizeId(id);
				await this.setObjectNotExistsAsync(base, { type: 'channel', common: { name: vehicle.name || id }, native: {} });
				const statusId = Number(vehicle.fmsstatus_id);
				for (const [key, name, type, role, val] of [
					['name', 'Funkrufname', 'string', 'text', vehicle.name || ''],
					['shortname', 'Fahrzeugtyp', 'string', 'text', vehicle.shortname || ''],
					['status', 'FMS-Status', 'number', 'value', statusId >= 1 ? statusId % 10 : null],
					['since', 'Status seit', 'number', 'value.time', vehicle.fmsstatus_ts ? vehicle.fmsstatus_ts * 1000 : null],
				]) {
					await this.setObjectNotExistsAsync(base + '.' + key, {
						type: 'state',
						common: { name: String(name), type: /** @type {ioBroker.CommonType} */ (type), role: String(role), read: true, write: false },
						native: {}
					});
					await this.setStateChangedAsync(base + '.' + key, { val, ack: true });
				}
			}
		} catch (error) {
			this.log.warn('vehicle status not processed: ' + (error && error.message));
		}
	}

	// Is called when adapter shuts down
	onUnload(callback) {
		try {
			if (this.refreshStateTimeout) {
				this.log.debug('clearing refreshStateTimeout');
				clearTimeout(this.refreshStateTimeout);
			}
			this.log.debug('cleaned everything up');
			callback();
		} catch (e) {
			callback();
		}
	}
}

// @ts-ignore parent is a valid property on module
if (module.parent) {
	// Export the constructor in compact mode
	/**
	 * @param {Partial<utils.AdapterOptions>} [options={}]
	 */
	module.exports = (options) => new Divera247(options);
} else {
	// otherwise start the instance directly
	new Divera247();
}