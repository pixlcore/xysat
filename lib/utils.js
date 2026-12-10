// xySat - xyOps Satellite - Utils
// Copyright (c) 2019 - 2025 PixlCore LLC
// BSD 3-Clause License -- see LICENSE.md

const fs = require('fs');
const cp = require('child_process');
const os = require('os');
const Class = require("class-plus");
const Tools = require("pixl-tools");
const Path = require('path');
const zlib = require('zlib');
const sqparse = require('shell-quote').parse;
const async = require('async');
const si = require('systeminformation');

module.exports = Class({
	
},
class Utils {
	
	cleanEnv() {
		// make copy and strip sensitive keys from env, for passing to plugin processes
		var env = Tools.copyHash(process.env);
		
		for (var key in env) {
			if (key.match(/^(XYOPS_|XYSAT_|SATELLITE_)/)) delete env[key];
		}
		
		// add some custom PATHs and set sane defaults (on linux/macos)
		if (!Tools.isWindows) {
			var paths = (env.PATH ? env.PATH.split(/:/) : []).concat([ 
				'/bin', '/sbin', '/usr/bin', '/usr/sbin', '/usr/local/bin', '/usr/local/sbin'
			]);
			paths.unshift( Path.join( env.HOME || '/root', '.local', 'bin' ) );
			paths.unshift( Path.join( process.cwd(), 'bin' ) );
			env.PATH = [...new Set(paths)].join(':');
		}
		
		return env;
	}
	
	checkJobEnv(job, env) {
		// Scan the final environment once, after all job variables have been added.
		// Leave headroom for arguments on Linux with a small stack limit and older macOS.
		// Windows uses UTF-16 and has a separate per-variable character limit.
		var max_size = (this.platform.darwin || this.platform.windows) ? 128 * 1024 : 64 * 1024;
		var max_var_size = this.platform.windows ? 32 * 1024 : max_size;
		var encoding = this.platform.windows ? 'utf16le' : 'utf8';
		var pointer_size = this.platform.windows ? 0 : 8;
		var total_size = this.platform.windows ? 2 : 16; // block or pointer-array terminators
		
		for (var key in env) {
			// Node omits undefined values. Count NAME=VALUE and its terminating NUL
			// using the platform encoding, rather than JavaScript string length.
			if (env[key] === undefined) continue;
			var size = Buffer.byteLength(key + '=' + String(env[key]), encoding) + (this.platform.windows ? 2 : 1);
			
			if (size > max_var_size) {
				// Remove the entire value; truncating JSON or strings would corrupt data.
				// Log only the name and size, as any value could contain a secret.
				delete env[key];
				this.appendMetaLog(job, 'WARNING: Environment variable ' + JSON.stringify(key) + ' omitted (' + size + ' bytes)');
			}
			else total_size += size + pointer_size;
		}
		
		// Reject an oversized total after removals, without dropping otherwise valid values.
		// if (total_size > max_size) {
		// 	job.description = 'Setup Error: Job environment exceeds the safe total size limit of ' + max_size + ' bytes';
		// 	return false;
		// }
		
		return true;
	}
	
	logMaint(level, msg, data) {
		// log debug msg with pseudo-component
		if (this.debugLevel(level)) {
			this.logger.set( 'component', 'Maint' );
			this.logger.print({ category: 'debug', code: level, msg: msg, data: data });
		}
	}
	
	getCPUFast(skey, callback) {
		// get CPU info fast
		var self = this;
		var info = {
			avgLoad: os.loadavg()[0],
			currentLoad: 0,
			cpus: [],
			totals: { user: 0, nice: 0, system: 0, irq: 0, idle: 100, active: 0, iowait: 0, softirq: 0 }
		};
		
		if (this.platform.linux) {
			// use /proc/stat on linux
			if (!this.cpuState[skey]) this.cpuState[skey] = {};
			var state = this.cpuState[skey];
			
			fs.readFile( '/proc/stat', 'utf8', function(err, data) {
				if (err) return callback(info);
				
				data.trim().split(/\n/).forEach( function(line) {
					if (line.match(/^\s*(cpu\d*)\s+(.+)$/)) {
						var cpu_key = RegExp.$1;
						var cpu_values = RegExp.$2.trim().split(/\s+/).map( function(value) { return parseInt(value); } );
						
						if (cpu_values.length && state.proc_stat && state.proc_stat[cpu_key]) {
							var cpu_deltas = cpu_values.map( function(value, idx) {
								return Math.max( 0, value - state.proc_stat[cpu_key][idx] );
							});
							
							var delta_total = 0;
							cpu_deltas.forEach( function(delta) { delta_total += delta; } );
							if (!delta_total) delta_total = 1; // prevent divide-by-zero
							
							// convert each to percentage of total
							var percents = cpu_deltas.map( function(delta) {
								return Tools.shortFloat( 100 - (100 * ((delta_total - delta) / delta_total)) );
							});
							
							// format for JSON
							var pct_fmt = {
								'user': Tools.clamp(percents[0], 0, 100),
								'nice': Tools.clamp(percents[1], 0, 100),
								'system': Tools.clamp(percents[2], 0, 100),
								'idle': Tools.clamp(percents[3], 0, 100),
								'iowait': Tools.clamp(percents[4], 0, 100),
								'irq': Tools.clamp(percents[5], 0, 100),
								'softirq': Tools.clamp(percents[6], 0, 100),
								'active': 100 - Tools.clamp(percents[3], 0, 100)
							};
							
							if (cpu_key == 'cpu') info.totals = pct_fmt;
							else info.cpus.push(pct_fmt);
						} // found state
						else {
							// fill with zeroes first time through
							var pct_fmt = { user:0, nice:0, system:0, idle:100, iowait:0, irq:0, softirq:0, active:0 };
							if (cpu_key == 'cpu') info.totals = pct_fmt;
							else info.cpus.push(pct_fmt);
						}
						
						if (!state.proc_stat) state.proc_stat = {};
						state.proc_stat[cpu_key] = cpu_values;
					}
				} ); // for each line
				
				info.currentLoad = info.totals.active;
				callback(info);
			} ); // fs.readFile
		}
		else {
			// non-linux, use os.cpus() API
			var cpus = os.cpus().map(cpu => cpu.times);
			var total_idle = 0;
			var total_active = 0;
			
			if (!this.cpuState[skey]) {
				// first call, initialize state, return all zeroes
				for (var idx = 0, len = cpus.length; idx < len; idx++) {
					info.cpus.push({ user: 0, nice: 0, system: 0, irq: 0, idle: 100, active: 0, iowait: 0, softirq: 0 });
				}
				this.cpuState[skey] = cpus;
				return callback(info);
			}
			
			var state = this.cpuState[skey];
			
			cpus.forEach( function(cpu, idx) {
				var prev = state[idx];
				var idle = cpu.idle - prev.idle;
				var active = (cpu.user - prev.user) + (cpu.nice - prev.nice) + (cpu.sys - prev.sys) + (cpu.irq - prev.irq);
				var delta = idle + active;
				
				total_idle += idle;
				total_active += active;
				
				info.cpus.push({
					user: ((cpu.user - prev.user) / delta) * 100,
					nice: ((cpu.nice - prev.nice) / delta) * 100,
					system: ((cpu.sys - prev.sys) / delta) * 100,
					irq: ((cpu.irq - prev.irq) / delta) * 100,
					idle: (idle / delta) * 100,
					active: (active / delta) * 100,
					iowait: 0, // n/a on darwin
					softirq: 0 // n/a on darwin
				});
			} );
			
			var total_time = total_idle + total_active;
			info.currentLoad = (total_active / total_time) * 100;
			
			// add up totals
			info.totals.idle = 0;
			info.cpus.forEach( function(cpu) {
				for (var key in cpu) {
					info.totals[key] += cpu[key];
				}
			} );
			
			// totals should be averages across all CPUs
			for (var key in info.totals) {
				info.totals[key] /= (info.cpus.length || 1);
			}
			
			this.cpuState[skey] = cpus;
			callback(info);
		}
	}
	
	getMemFast(callback) {
		// get memory information fast
		var self = this;
		var info = {
			total: os.totalmem(),
    		free: os.freemem()
		};
		info.used = info.total - info.free;
		info.available = info.free;
		
		if (this.platform.linux) {
			// use /proc/meminfo on linux
			fs.readFile('/proc/meminfo', 'utf8', function (err, data) {
				if (err) return callback(info);
				
				data.trim().split(/\n/).forEach( function(line) {
					// MemAvailable:   15873932 kB
					if (line.match(/^\s*(\w+)\:\s*(.+)$/)) {
						var key = RegExp.$1;
						var value = RegExp.$2;
						info[ key.replace(/^Mem/, '').toLowerCase() ] = Tools.getBytesFromText(value);
					}
				} );
				
				// compute estimate of available mem
				if (!info.available && info.free && info.buffers) info.available = info.free + info.buffers;
				callback(info);
			});
		}
		else if (this.platform.darwin) {
			// use vm_stat on macos
			cp.execFile( '/usr/bin/vm_stat', [], { timeout: 750 }, function(err, stdout, stderr) {
				if (err) return callback(info);
				
				stdout.trim().split(/\n/).forEach( function(line) {
					// Pages free: 2596.
					if (line.trim().match(/^Pages\s+(\w+)\:\s*(\d+)\./)) {
						var key = RegExp.$1;
						var value = RegExp.$2;
						info[ key.toLowerCase() ] = parseInt(value, 10) * self.memPageSize;
					}
					else if (line.match(/File\-backed\s+pages\:\s*(\d+)\./)) {
						info.filemapped = parseInt(RegExp.$1, 10) * self.memPageSize;
					}
					else if (line.match(/Pages\s+stored\s+in\s+compressor\:\s*(\d+)\./)) {
						info.compressed = parseInt(RegExp.$1, 10) * self.memPageSize;
					}
				});
				
				// compute estimate of available mem
				if (info.used && info.active) {
					info.buffers = info.used - info.active;
              		info.available = info.free + info.buffers;
				}
				
				// rough estimate of cached
				info.cached = (info.inactive || 0) + (info.compressed || 0) + (info.filemapped || 0);
				
				callback(info);
			} );
		}
		else callback(info);
	}
	
	getDiskFast(callback) {
		// get disk stats fast
		var info = { rx: 0, wx: 0 };
		
		if (this.platform.linux) {
			// Share device selection with the minute byte and I/O collectors.
			// Keep the lightweight QuickMon payload limited to its existing fields.
			this.getDiskCounters( function(data) {
				callback({ rx: data.rx, wx: data.wx });
			} );
		}
		else if (this.platform.darwin) {
			// macos mode, we need to exec a thing
			cp.execFile( '/usr/sbin/ioreg', ['-c', 'IOBlockStorageDriver', '-k', 'Statistics', '-r', '-w0'], { timeout: 750 }, function(err, stdout, stderr) {
				if (err) return callback(info);
				
				stdout.trim().split(/\n/).forEach( function(line) {
					// "Bytes (Read)"=1367766069248
					// "Bytes (Write)"=899319865344
					if (line.match(/\"Bytes\s*\(Read\)\"\=(\d+)/)) info.rx += parseInt(RegExp.$1, 10);
					if (line.match(/\"Bytes\s*\(Write\)\"\=(\d+)/)) info.wx += parseInt(RegExp.$1, 10);
				});
				
				callback(info);
			} );
		}
		else callback(info);
	}
	
	getDiskCounters(callback) {
		// Read Linux whole-device counters without relying on filesystem mounts.
		// ZFS mounts datasets rather than block devices, so a mountpoint filter
		// would miss its underlying disks. One /proc read also avoids subprocesses.
		var info = { rx: 0, wx: 0, rIO: 0, wIO: 0, rWaitTime: 0, wWaitTime: 0, tWaitTime: 0 };
		
		fs.readFile( '/proc/diskstats', 'utf8', function(err, data) {
			// The optional error lets the minute collector retain its last good
			// baseline instead of turning a transient read failure into a rate spike.
			if (err) return callback(info, err);
			
			data.trim().split(/\n/).forEach( function(line) {
				var parts = line.trim().split(/\s+/);
				if (parts.length < 14) return;
				
				// Skip virtual/stacked devices and hardware partitions, whose I/O is
				// already included in the underlying whole-device counters.
				var dev = parts[2];
				if (/^(dm-\d+|md\d+|loop\d+|ram\d+|zram\d+|sr\d+|fd\d+)$/i.test(dev)) return;
				if (/^zd\d+(p\d+)?$/i.test(dev)) return; // ZFS zvols and their partitions
				if (/^nvme\d+n\d+p\d+$/i.test(dev)) return;
				if (/^mmcblk\d+p\d+$/i.test(dev)) return;
				if (/^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+)\d+$/i.test(dev)) return;
				
				// /proc prefixes the kernel stat fields with major, minor and name.
				// Sectors are always 512 bytes here. Preserve SI's wait-time meanings,
				// including weighted I/O milliseconds for tWaitTime (not busy time).
				var counters = {
					rx: Number(parts[5]) * 512,
					wx: Number(parts[9]) * 512,
					rIO: Number(parts[3]),
					wIO: Number(parts[7]),
					rWaitTime: Number(parts[6]),
					wWaitTime: Number(parts[10]),
					tWaitTime: Number(parts[13])
				};
				
				// Ignore malformed rows so one bad value cannot poison every total.
				if (Object.values(counters).some( function(value) { return !Number.isFinite(value) || (value < 0); } )) return;
				for (var key in info) info[key] += counters[key];
			} );
			
			callback(info);
		} );
	}
	
	getDiskStatsFast(callback) {
		// Build Linux minute samples using the same counters as QuickMon.
		// Preserve the existing stats.fs and stats.io schemas for custom monitors.
		var self = this;
		
		this.getDiskCounters( function(data, err) {
			var now = Date.now();
			var prev = self.diskState;
			if (err && prev) data = prev;
			
			var stats = {
				fs: {
					rx: data.rx, wx: data.wx, tx: data.rx + data.wx,
					rx_sec: null, wx_sec: null, tx_sec: null, ms: 0
				},
				io: {
					rIO: data.rIO, wIO: data.wIO, tIO: data.rIO + data.wIO,
					rIO_sec: null, wIO_sec: null, tIO_sec: null,
					rWaitTime: data.rWaitTime, wWaitTime: data.wWaitTime, tWaitTime: data.tWaitTime,
					rWaitPercent: null, wWaitPercent: null, tWaitPercent: null, ms: 0
				}
			};
			
			// Only minute samples advance this baseline. QuickMon remains stateless,
			// and a failed read leaves the last successful counters and time intact.
			if (!err) {
				if (prev && (now > prev.ms)) {
					var elapsed = now - prev.ms;
					var seconds = elapsed / 1000;
					stats.fs.ms = stats.io.ms = elapsed;
					
					// Clamp resets or device removals to zero rather than negative rates.
					stats.fs.rx_sec = Math.max(0, data.rx - prev.rx) / seconds;
					stats.fs.wx_sec = Math.max(0, data.wx - prev.wx) / seconds;
					stats.fs.tx_sec = stats.fs.rx_sec + stats.fs.wx_sec;
					stats.io.rIO_sec = Math.max(0, data.rIO - prev.rIO) / seconds;
					stats.io.wIO_sec = Math.max(0, data.wIO - prev.wIO) / seconds;
					stats.io.tIO_sec = stats.io.rIO_sec + stats.io.wIO_sec;
					
					// These are accumulated request times, so concurrent I/O and multiple
					// disks can legitimately produce wait percentages above 100 percent.
					stats.io.rWaitPercent = Math.max(0, data.rWaitTime - prev.rWaitTime) * 100 / elapsed;
					stats.io.wWaitPercent = Math.max(0, data.wWaitTime - prev.wWaitTime) * 100 / elapsed;
					stats.io.tWaitPercent = Math.max(0, data.tWaitTime - prev.tWaitTime) * 100 / elapsed;
				}
				
				self.diskState = { ...data, ms: now };
			}
			
			callback(stats);
		} );
	}
	
	getNetFast(callback) {
		// get net stats fast
		var self = this;
		var info = { rx: 0, tx: 0 };
		var ifaces = [];
		
		for (var iface in this.interfaces) {
			if (iface.match(/^\w+$/) && this.interfaces[iface][0] && !this.interfaces[iface][0].internal) ifaces.push(iface);
		}
		if (!ifaces.length) return callback(info);
		
		if (this.platform.linux) {
			// use /proc/net/dev for linux (all external interfaces)
			var re = new RegExp("^\\s*(" + ifaces.join('|') + ")\\:" );
			
			fs.readFile( '/proc/net/dev', 'utf8', function(err, data) {
				if (err) return callback(info);
				
				data.trim().split(/\n/).forEach( function(line) {
					if (!line.match(re)) return;
					var parts = line.trim().split(/\s+/);
					info.rx += parseInt(parts[1], 10); // RX bytes
					info.tx += parseInt(parts[9], 10); // TX bytes
				} );
				
				callback(info);
			});
		}
		else if (this.platform.darwin) {
			// use netstat for macos (first external interface only)
			cp.execFile( '/usr/sbin/netstat', ['-bdI', this.defaultInterfaceName], { timeout: 750 }, function(err, stdout, stderr) {
				if (err) return callback(info);
				// Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll Drop
				// en0        1500  <Link#14>   f4:d4:88:6c:4b:ee 317608715     0 429293416196 52253328     0 11215265711     0 104
				var lines = stdout.trim().split(/\n/);
				if (lines.length < 2) return callback(info);
				
				var headers = lines.shift().trim().split(/\s+/);
				var cols = lines.shift().trim().split(/\s+/);
				
				var data = {};
				for (var idx = 0, len = headers.length; idx < len; idx++) {
					data[ headers[idx] ] = cols[idx];
				}
				
				info.rx += parseInt( data.Ibytes || 0, 10 );
				info.tx += parseInt( data.Obytes || 0, 10 );
				
				callback(info);
			});
		}
		else callback(info);
	}
	
	getNetworkInterfacesFast(callback) {
		// get detailed network interface info without launching any subprocesses
		// (linux only -- combines Node's address data, /proc counters and /sys metadata)
		var self = this;
		var now = Date.now();
		var result = {
			interfaces: {},
			stats: {
				ifaces: [],
				rx_bytes: 0,
				rx_dropped: 0,
				rx_errors: 0,
				rx_sec: 0,
				tx_bytes: 0,
				tx_dropped: 0,
				tx_errors: 0,
				tx_sec: 0
			}
		};
		
		// Node provides all assigned addresses without any shell commands.
		// Keep this guarded, as libuv can very occasionally fail this call.
		var native_ifaces = {};
		try { native_ifaces = os.networkInterfaces() || {}; }
		catch (err) {
			this.logError('monitor', "Failed to read network interfaces: " + err);
			return callback(result);
		}
		if (!this.interfaceState) this.interfaceState = {};
		
		// Refresh the shared snapshot used by the lightweight monitor as well.
		this.interfaces = native_ifaces;
		if (!native_ifaces[this.defaultInterfaceName]) {
			this.defaultInterfaceName = Tools.firstKey(native_ifaces);
		}
		
		Object.keys(native_ifaces).forEach( function(iface_name) {
			var addresses = native_ifaces[iface_name] || [];
			var iface = result.interfaces[iface_name] = {
				iface: iface_name,
				ifaceName: iface_name,
				default: (iface_name == self.defaultInterfaceName),
				ip4: '',
				ip4subnet: '',
				ip6: '',
				ip6subnet: '',
				mac: '',
				internal: false,
				virtual: false,
				operstate: 'unknown',
				type: 'unknown',
				duplex: '',
				mtu: 0,
				speed: null,
				dhcp: false,
				dnsSuffix: '',
				ieee8021xAuth: '',
				ieee8021xState: '',
				carrierChanges: 0,
				rx_bytes: 0,
				rx_dropped: 0,
				rx_errors: 0,
				rx_sec: null,
				tx_bytes: 0,
				tx_dropped: 0,
				tx_errors: 0,
				tx_sec: null,
				ms: 0
			};
			
			addresses.forEach( function(address) {
				var family = address.family;
				iface.internal = iface.internal || !!address.internal;
				if (!iface.mac && address.mac) iface.mac = address.mac;
				
				// Prefer routable addresses over IPv4/IPv6 link-local addresses.
				if ((family == 'IPv4') || (family == 4)) {
					if (!iface.ip4 || (iface.ip4.match(/^169\.254\./) && !address.address.match(/^169\.254\./))) {
						iface.ip4 = address.address;
						iface.ip4subnet = address.netmask;
					}
				}
				else if ((family == 'IPv6') || (family == 6)) {
					if (!iface.ip6 || (iface.ip6.match(/^fe80:/i) && !address.address.match(/^fe80:/i))) {
						iface.ip6 = address.address;
						iface.ip6subnet = address.netmask;
					}
				}
			} );
			
			// Loopback devices are represented as virtual in the xyOps UI.
			if (iface.internal) iface.type = 'virtual';
		} );
		
		// Read all interface counters at once.  Unlike per-interface shell commands,
		// this remains cheap even on hosts with many bridges and virtual adapters.
		fs.readFile( '/proc/net/dev', 'utf8', function(err, data) {
			var next_state = {};
			
			if (!err) data.trim().split(/\n/).forEach( function(line) {
				var colon_idx = line.indexOf(':');
				if (colon_idx < 0) return;
				
				var iface_name = line.substring(0, colon_idx).trim();
				var iface = result.interfaces[iface_name];
				if (!iface) return;
				
				var cols = line.substring(colon_idx + 1).trim().split(/\s+/);
				if (cols.length < 16) return;
				
				iface.rx_bytes = parseInt(cols[0], 10) || 0;
				iface.rx_errors = parseInt(cols[2], 10) || 0;
				iface.rx_dropped = parseInt(cols[3], 10) || 0;
				iface.tx_bytes = parseInt(cols[8], 10) || 0;
				iface.tx_errors = parseInt(cols[10], 10) || 0;
				iface.tx_dropped = parseInt(cols[11], 10) || 0;
				
				var prev = self.interfaceState[iface_name];
				if (prev && prev.ms && (now > prev.ms)) {
					iface.ms = now - prev.ms;
					iface.rx_sec = Math.max( 0, iface.rx_bytes - prev.rx_bytes ) / (iface.ms / 1000);
					iface.tx_sec = Math.max( 0, iface.tx_bytes - prev.tx_bytes ) / (iface.ms / 1000);
				}
				
				next_state[iface_name] = {
					ms: now,
					rx_bytes: iface.rx_bytes,
					tx_bytes: iface.tx_bytes
				};
			} );
			
			// Replace the cache so removed interfaces do not accumulate forever.
			// Retain the last good sample if /proc was temporarily unavailable.
			if (!err) self.interfaceState = next_state;
			
			// Add up the same external-interface totals previously supplied by SI.
			Object.keys(result.interfaces).forEach( function(iface_name) {
				var iface = result.interfaces[iface_name];
				if (iface.internal) return;
				
				result.stats.ifaces.push(iface_name);
				result.stats.rx_bytes += iface.rx_bytes;
				result.stats.rx_dropped += iface.rx_dropped;
				result.stats.rx_errors += iface.rx_errors;
				result.stats.rx_sec += iface.rx_sec || 0;
				result.stats.tx_bytes += iface.tx_bytes;
				result.stats.tx_dropped += iface.tx_dropped;
				result.stats.tx_errors += iface.tx_errors;
				result.stats.tx_sec += iface.tx_sec || 0;
			} );
			
			// Enrich the address/counter data from small asynchronous sysfs reads.
			// Limit concurrency so a host with hundreds of adapters stays well behaved.
			async.eachLimit( Object.keys(result.interfaces), 16,
				function(iface_name, done) {
					var iface = result.interfaces[iface_name];
					if (!iface_name.match(/^[\w.\-:@]+$/)) return done();
					
					var sys_path = Path.join('/sys/class/net', iface_name);
					var virtual_path = Path.join('/sys/devices/virtual/net', iface_name);
					var read_value = function(path, next) {
						fs.readFile( path, 'utf8', function(err, data) {
							next( null, err ? '' : data );
						} );
					};
					
					async.parallel({
						operstate: function(next) { read_value( Path.join(sys_path, 'operstate'), next ); },
						duplex: function(next) { read_value( Path.join(sys_path, 'duplex'), next ); },
						mtu: function(next) { read_value( Path.join(sys_path, 'mtu'), next ); },
						speed: function(next) { read_value( Path.join(sys_path, 'speed'), next ); },
						carrierChanges: function(next) { read_value( Path.join(sys_path, 'carrier_changes'), next ); },
						virtual: function(next) { fs.stat( virtual_path, function(err) { next(null, !err); } ); },
						wireless: function(next) { fs.stat( Path.join(sys_path, 'wireless'), function(err) { next(null, !err); } ); }
					},
					function(err, values) {
						// Individual empty values are expected for unsupported fields.
						values = values || {};
						if (values.operstate) iface.operstate = values.operstate.trim();
						if (values.duplex) iface.duplex = values.duplex.trim();
						if (values.mtu) iface.mtu = parseInt(values.mtu, 10) || 0;
						if (values.carrierChanges) iface.carrierChanges = parseInt(values.carrierChanges, 10) || 0;
						
						var speed = parseInt(values.speed, 10);
						iface.speed = ((speed >= 0) && isFinite(speed)) ? speed : null;
						iface.virtual = !iface.internal && !!values.virtual;
						
						if (iface.internal || values.virtual) iface.type = 'virtual';
						else if (values.wireless) iface.type = 'wireless';
						else iface.type = 'wired';
						done();
					}
					);
				},
				function() { callback(result); }
			);
		} );
	}
	
	getProcsCached(callback) {
		// get process information, cached with a dynamic rolling debounce
		// (TTL is based on the previous cache miss elapsed time)
		// (designed to throttle on slower machines, or with thousands of processes)
		var self = this;
		var now = Tools.timeNow();
		var cache = this.procCache;
		
		if (cache.data) {
			if (now < cache.expires) {
				// still fresh
				return callback( Tools.copyHash(cache.data, true) );
			}
		}
		
		this.getProcsFast( function(data) {
			// save cache data
			cache.data = data;
			cache.date = Tools.timeNow();
			cache.elapsed = cache.date - now;
			cache.expires = cache.date + (cache.elapsed * 5);
			callback( Tools.copyHash(cache.data, true) );
		} );
	}
	
	getProcsFast(callback) {
		// get process information fast
		var self = this;
		var now = Tools.timeNow(true);
		
		if (this.platform.windows) {
			return si.processes( function(data) {
				data.list.forEach( function(proc) {
					// convert data to our native format
					try { 
						proc.started = Math.floor( (new Date(proc.started)).getTime() / 1000 );
						proc.age = now - proc.started;
					}
					catch (e) { proc.started = proc.age = 0; }
					
					// some commands are quoted
					proc.command = proc.command.replace(/^\"(.+?)\"/, '$1');
					
					// cleanup state
					proc.state = Tools.ucfirst( proc.state || 'unknown' );
					
					// memory readings are in kilobytes
					proc.memRss *= 1024;
					proc.memVsz *= 1024;
					
					// delete redundant props
					delete proc.path;
					delete proc.params;
				});
				callback(data);
			} );
		} // windows
		
		var info = { list: [] };
		if (!this.psBin) return callback(info);
		
		var ps_args = [];
		var ps_opts = {
			env: Object.assign( {}, process.env ),
			maxBuffer: 1024 * 1024 * 100, 
			timeout: 30000 
		};
		const colMap = {
			ppid: 'parentPid',
			rss: 'memRss',
			vsz: 'memVsz',
			tt: 'tty',
			thcnt: 'threads',
			pri: 'priority',
			ni: 'nice',
			s: 'state',
			stat: 'state',
			elapsed: 'age',
			cls: 'class',
			gid: 'group',
			args: 'command'
		};
		const stateMap = {
			I: 'Idle',
			S: 'Sleeping',
			D: 'Sleeping',
			U: 'Sleeping',
			R: 'Running',
			Z: 'Zombie',
			T: 'Stopped',
			t: 'Stopped',
			W: 'Paged',
			X: 'Dead'
		};
		const classMap = {
			TS: 'Other',
			FF: 'FIFO',
			RR: 'RR',
			B: 'Batch',
			ISO: 'ISO',
			IDL: 'Idle',
			DLN: 'Deadline'
		};
		const filterMap = {
			pid: parseInt,
			parentPid: parseInt,
			priority: parseInt,
			nice: parseInt,
			threads: parseInt,
			time: parseInt,
			
			// cpu: parseFloat,
			mem: parseFloat,
			
			cpu: function(value) {
				// divide by CPU count for real value
				return parseFloat(value) / self.numCPUs;
			},
			
			age: function(value) {
				if (value.match(/^\d+$/)) return parseInt(value);
				if (value.match(/^(\d+)\-(\d+)\:(\d+)\:(\d+)$/)) {
					// DD-HH:MI:SS
					var [ dd, hh, mi, ss ] = [ RegExp.$1, RegExp.$2, RegExp.$3, RegExp.$4 ];
					return ( (parseInt(dd) * 86400) + (parseInt(hh) * 3600) + (parseInt(mi) * 60) + parseInt(ss) );
				}
				if (value.match(/^(\d+)\:(\d+)\:(\d+)$/)) {
					// HH:MI:SS
					var [ hh, mi, ss ] = [ RegExp.$1, RegExp.$2, RegExp.$3 ];
					return ( (parseInt(hh) * 3600) + (parseInt(mi) * 60) + parseInt(ss) );
				}
				if (value.match(/^(\d+)\:(\d+)$/)) {
					// MI:SS
					var [ mi, ss ] = [ RegExp.$1, RegExp.$2 ];
					return ( (parseInt(mi) * 60) + parseInt(ss) );
				}
				return 0;
			},
			memRss: function(value) {
				return parseInt(value) * 1024;
			},
			memVsz: function(value) {
				return parseInt(value) * 1024;
			},
			state: function(value) {
				return stateMap[value.substring(0, 1)] || 'Unknown';
			},
			class: function(value) {
				return classMap[value] || 'Unknown';
			},
			group: function(value) {
				if (value.match(/^\d+$/)) {
					var group = Tools.getgrnam( value, true ); // cached in ram
					if (group && group.name) return group.name;
				}
				return value;
			}
		};
		
		if (this.platform.linux) {
			// PID    PPID USER     %CPU   RSS ELAPSED S PRI  NI    VSZ TT       %MEM CLS GROUP    THCNT     TIME COMMAND
			ps_args = ['-eo', 'pid,ppid,user,%cpu,rss,etimes,state,pri,nice,vsz,tty,%mem,class,group,thcount,times,args'];
			ps_opts.env.LC_ALL = 'C';
		}
		else if (this.platform.darwin) {
			// PID  PPID  %CPU %MEM PRI      VSZ    RSS NI     ELAPSED STAT TTY      USER               GID ARGS
			ps_args = ['-axro', 'pid,ppid,%cpu,%mem,pri,vsz,rss,nice,etime,state,tty,user,group,args'];
		}
		else if (this.platform.freebsd) {
			// FreeBSD uses BSD process selection flags, not the GNU "-e" form
			// PID  PPID  %CPU %MEM PRI      VSZ    RSS NI     ELAPSED STAT TTY      USER GROUP COMMAND
			ps_args = ['-ax', '-o', 'pid,ppid,%cpu,%mem,pri,vsz,rss,nice,etime,state,tty,user,group,args'];
			ps_opts.env.LC_ALL = 'C';
		}
		
		cp.execFile( this.psBin, ps_args, ps_opts, function(err, stdout, stderr) {
			if (err) return callback(info);
			
			var lines = stdout.trim().split(/\n/);
			var headers = lines.shift().trim().split(/\s+/).map( function(key) { return key.trim().toLowerCase().replace(/\W+/g, ''); } );
			
			lines.forEach( function(line) {
				var cols = line.trim().split(/\s+/);
				
				// Skip incomplete rows before passing undefined values to field converters.
				if (cols.length < headers.length) return;
				
				if (cols.length > headers.length) {
					var extras = cols.splice(headers.length);
					cols[ headers.length - 1 ] += ' ' + extras.join(' ');
				}
				var proc = {};
				
				headers.forEach( function(key, idx) {
					key = colMap[key] || key;
					proc[key] = filterMap[key] ? filterMap[key](cols[idx]) : cols[idx];
				} );
				
				proc.started = Math.max(0, now - (proc.age || 0));
				
				// state bookkeeping
				var state = proc.state.toLowerCase();
				info[ state ] = (info[ state ] || 0) + 1;
				info.all = (info.all || 0) + 1;
				
				// filter out ps itself
				if ((proc.parentPid == process.pid) && (proc.command.startsWith(self.psBin))) return;
				
				info.list.push(proc);
			} );
			
			callback(info);
		}); // cp.execFile
	}
	
	archiveLogs() {
		// archive logs and delete old ones, if configured
		var self = this;
		var now = Tools.timeNow(true);
		var src_spec = Path.join( this.config.get('log_dir'), '*.log' );
		var arch_path = this.config.get('log_archive_path');
		if (!arch_path) return;
		
		this.logMaint(5, "Beginning daily log archive to: " + arch_path);
		
		this.logger.archive( src_spec, arch_path, now - 1080, function(err) {
			if (err) self.logError('archive', "Failed to archive logs: " + err);
			else self.logMaint(5, "Log archive complete");
			
			var keep = self.config.get('log_archive_keep');
			if (!keep) return;
			
			keep = Tools.getSecondsFromText(keep);
			if (!keep) return;
			
			Tools.findFiles( Path.dirname(arch_path), {
				filter: function(file, stats) {
					// only include files older than specified
					return (stats.mtimeMs / 1000) < now - keep; 
				}
			},
			function(err, files) {
				if (err) self.logError('archive', "Failed to glob for old logs: " + err);
				if (!files || !files.length) return;
				
				async.eachSeries(files,
					function(file, callback) {
						self.logMaint(6, "Deleting old log archive: " + file);
						fs.unlink( file, function(err) {
							if (err) self.logError('archive', "Failed to delete old log archive: " + file + ": " + err);
							callback();
						} );
					},
					function() {
						self.logMaint(5, "Log archive deletion complete");
					}
				);
			});
		} ); // archive
	}
	
	upgradeSatellite() {
		// received upgrade request from master
		var self = this;
		if (!this.upgradeRequest) this.logMaint(1, "Received upgrade request from master");
		
		// An older conductor may still request an upgrade for a custom installation.
		if (this.features.customInstall) {
			delete this.upgradeRequest;
			var msg = "xySat uses a custom install location, so it must be upgraded manually.";
			this.logError('upgrade', msg);
			if (this.socket && this.socket.connected && this.socket.auth) {
				this.socket.send('warning', { description: os.hostname() + ": " + msg });
			}
			return;
		}
		
		// sanity
		if (this.debug) {
			this.logError('upgrade', "Cannot self-upgrade in debug mode.");
			return;
		}
		
		// if jobs are active, wait until they complete
		if (Tools.firstKey(this.activeJobs)) {
			this.logMaint(3, "Jobs still active, upgrade will wait until they all complete", { jobs: Object.keys(this.activeJobs) });
			this.upgradeRequest = true;
			return;
		}
		delete this.upgradeRequest;
		
		// make sure only one upgrade runs at a time
		if (this.upgradeInProgress) {
			this.logError('upgrade', "An upgrade is already in progress. Aborting upgrade request.");
			return;
		}
		this.upgradeInProgress = true;
		this.logMaint(1, "Starting self-upgrade process");
		
		// Authenticate the upgrade request with this server's configured token.
		var query = { 
			s: this.config.get('server_id'),
			t: this.config.get('auth_token')
		};
		
		var url = (this.socket.secure ? 'https:' : 'http:') + '//' + this.socket.host + ':' + this.socket.port + '/api/app/satellite/upgrade' + Tools.composeQueryString(query);
		var cmd = '';
		var log_file = Path.resolve( this.config.get('log_dir'), 'background.log' );
		try { fs.unlinkSync(log_file); } catch (e) {;} // log is exclusive
		
		var timer = null;
		var timed_out = false;
		
		function failWindowsUpgrade(message, output) {
			self.logError('upgrade', message, output);
			
			// A late exit must not clear the lock for a newer attempt or send a second alert.
			if (timed_out) return;
			clearTimeout(timer);
			delete self.upgradeInProgress;
			
			if (self.socket && self.socket.connected && self.socket.auth) {
				self.socket.send('critical', { description: message, details: 'See Error.log on the satellite for details.' });
			}
		}
		
		if (this.platform.windows) {
			// Task Scheduler starts the updater independently of the satellite service.
			var task = `xyops-upgrade-${Date.now()}`;
			var temp_file = Path.join( os.tmpdir(), `${task}.ps1` );
			var run_marker = `xySat started task ${task}`;
			
			this.logMaint(5, "Upgrade task ID: " + task);
			this.logMaint(5, "Upgrade temp file: " + temp_file );
			this.logMaint(5, "Upgrade log file: " + log_file );
			
			try {
				fs.writeFileSync( temp_file, `Start-Transcript -Path '${log_file}' -Append | Out-Null\nIEX (Invoke-WebRequest -UseBasicParsing -Uri '${url}&os=windows').Content\nRemove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force\nStop-Transcript | Out-Null\n` );
			}
			catch (err) {
				return failWindowsUpgrade(`Failed to write satellite upgrade script for ${task}: ${err.message}`);
			}
			
			var tr = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File \\"${temp_file}\\"`;
			// Use a locale-free schedule and mark when /Run succeeds so cleanup failures can be identified.
			cmd = `schtasks /Create /TN "${task}" /SC ONSTART /RU SYSTEM /RL HIGHEST /TR "${tr}"`;
			// Use cmd.exe's single & so /Delete runs even if echo fails.
			cmd += ` && schtasks /Run /TN "${task}" && (echo ${run_marker} & schtasks /Delete /TN "${task}" /F)`;
		}
		else if (this.curlBin) {
			cmd = `${this.curlBin} -fsSL "${url}" | /bin/sh`;
		}
		else if (this.wgetBin) {
			cmd = `${this.wgetBin} -q -O- "${url}" | /bin/sh`;
		}
		else {
			this.logError('upgrade', "Cannot self-upgrade without curl or wget installed.");
			delete self.upgradeInProgress;
			return;
		}
		
		this.logMaint(3, "Executing self-upgrade command: " + cmd.replace(/([\?\&]t\=)(\w+)/, '$1****'));
		
		// Windows PowerShell writes its own transcript. Capture scheduler diagnostics separately.
		var fd = 0;
		if (!this.platform.windows) {
			fd = fs.openSync( log_file, 'a' );
			fs.writeSync( fd, `\nStarting upgrade run at ${(new Date()).toString()}.\n` );
		}
		
		// issue command by shelling out in a detached child
		var child = null;
		try {
			child = cp.spawn( cmd, { 
				cwd: process.cwd(),
				env: Tools.copyHashRemoveKeys( process.env, { __daemon: 1 } ),
				shell: true,
				detached: true,
				stdio: this.platform.windows ? ['ignore', 'pipe', 'pipe'] : ['ignore', fd, fd],
				windowsHide: true
			} );
			if (this.platform.windows) {
				var stdout = '', stderr = '', spawn_error = null;
				child.stdout.setEncoding('utf8').on('data', function(data) { stdout += data; });
				child.stderr.setEncoding('utf8').on('data', function(data) { stderr += data; });
				child.once('error', function(err) { spawn_error = err; });
				
				// Wait for both output streams to close before reporting the scheduler result.
				child.once('close', function(code, signal) {
					if (spawn_error) return failWindowsUpgrade(`Failed to launch schtasks for ${task}: ${spawn_error.message}`);
					if (code === 0) return;
					
					var status = signal ? `signal ${signal}` : `exit code ${code}`;
					var started = stdout.includes(run_marker);
					var output = { stdout: stdout.replace(run_marker, '').trim(), stderr: stderr.trim() };
					
					if (started) self.logError('upgrade', `Failed to delete satellite upgrade task ${task} (schtasks ${status})`, output);
					else failWindowsUpgrade(`Failed to start satellite upgrade task ${task} (schtasks ${status})`, output);
				});
			}
			else {
				child.on('error', function(err) {
					self.logError('upgrade', "Failed to upgrade satellite: " + err);
				});
			}
			child.unref();
		}
		catch (err) {
			if (this.platform.windows) return failWindowsUpgrade(`Failed to launch schtasks for ${task}: ${err.message}`);
			this.logError('upgrade', "Failed to upgrade satellite: " + err);
		}
		
		if (fd) fs.closeSync(fd); // child keeps a copy
		
		// set unref'd timer in case the background command fails
		var timeout_sec = this.config.get('upgrade_timeout_sec') || 60;
		timer = setTimeout( function() {
			// release upgrade lock after timeout, so failed upgrades can be retried
			timed_out = true;
			delete self.upgradeInProgress;
			
			if (!self.socket || !self.socket.connected || !self.socket.auth) return;
			var description = `Satellite upgrade did not complete within ${timeout_sec} seconds.`;
			var contents;
			try {
				contents = fs.readFileSync(log_file, 'utf8');
			}
			catch (err) {
				if (self.platform.windows) self.socket.send('critical', { description, details: 'The PowerShell transcript is unavailable.' });
				return;
			}
			
			contents = (contents || '').trim() || '(Empty log file)';
			var details = "**Log Contents:**\n\n```\n" + contents + "\n```\n";
			self.socket.send('critical', { description, details });
			try { fs.unlinkSync(log_file); } catch (err) {;}
		}, 1000 * timeout_sec );
		
		timer.unref();
	}
	
	uninstallSatellite() {
		// completely shutdown and uninstall satellite -- called from websocket
		var self = this;
		this.logDebug(1, "Received conductor command to uninstall satellite -- goodbye!");
		
		var cmd = process.execPath;
		var args = [ require.main.filename, "--uninstall" ];
		this.logDebug(5, "Spawning background process to perform delete", {
			cmd, args, tmpdir: os.tmpdir()
		});
		
		// issue command by exec'ing our control script in a detached child
		var child = null;
		try {
			child = cp.spawn( cmd, args, { 
				detached: true,
				stdio: ['ignore', 'ignore', 'ignore'],
				windowsHide: true
			} );
			child.on('error', function(err) {
				self.logError('uninstall', "Failed to uninstall satellite: " + err);
			});
			child.unref();
		}
		catch (err) {
			this.logError('uninstall', "Failed to uninstall satellite: " + err);
		}
	}
	
	parseDockerStatRow(row) {
		// convert docker stat format to raw bytes and otherwise sortable values
		// {"BlockIO":"21.3GB / 2.4GB","CPUPerc":"1.37%","Container":"260b34079fe6970132aeab5cd5d6f738d456684603e8db2b9126fff6c23c4614","ID":"260b34079fe6","MemPerc":"2.14%","MemUsage":"171.3MiB / 7.807GiB","Name":"xyops01","NetIO":"523MB / 146MB","PIDs":"23"}
		
		var cont = {
			id: row.ID,
			name: row.Name,
			cpu: parseFloat( row.CPUPerc ),
			pids: parseInt( row.PIDs ),
			disk_read: 0,
			disk_write: 0,
			disk_total: 0,
			mem_usage: 0,
			mem_total: 0,
			net_read: 0,
			net_write: 0,
			net_total: 0
		};
		
		if (row.BlockIO) {
			// the BlockIO numbers are in decimal units (1000)
			// "BlockIO":"21.3GB / 2.4GB"
			var parts = String(row.BlockIO).split(/\s*\/\s*/);
			cont.disk_read = Tools.getBytesFromText( String(parts[0]), 1000 );
			cont.disk_write = Tools.getBytesFromText( String(parts[1]), 1000 );
			cont.disk_total = cont.disk_read + cont.disk_write;
		}
		if (row.NetIO) {
			// the NetIO numbers are in decimal units (1000)
			// "NetIO":"523MB / 146MB"
			var parts = String(row.NetIO).split(/\s*\/\s*/);
			cont.net_read = Tools.getBytesFromText( String(parts[0]), 1000 );
			cont.net_write = Tools.getBytesFromText( String(parts[1]), 1000 );
			cont.net_total = cont.net_read + cont.net_write;
		}
		if (row.MemUsage) {
			// the MemUsage numbers are in binary units (1024)
			// "MemUsage":"171.3MiB / 7.807GiB"
			var parts = String(row.MemUsage).split(/\s*\/\s*/);
			cont.mem_usage = Tools.getBytesFromText( String(parts[0]), 1024 );
			cont.mem_total = Tools.getBytesFromText( String(parts[1]), 1024 );
		}
		
		return cont;
	}
	
	mergeConcatInto(a, b) {
		// like Tools.mergeHashInto, but adds array concat
		for (var key in b) {
			if (Array.isArray(a[key]) && Array.isArray(b[key])) {
				a[key] = a[key].concat( b[key] );
			}
			else {
				a[key] = b[key];
			}
		}
	}
	
	debounce(func, freq) {
		// Debounce Function Generator
		// Fires once immediately, then never again until freq ms
		var timeout = null;
		var requestFire = false;
		
		return function() {
			var context = this, args = arguments;
			var later = function() {
				timeout = null;
				if (requestFire) {
					func.apply(context, args);
					requestFire = false;
				}
			};
			if (!timeout) {
				func.apply(context, args);
				timeout = setTimeout(later, freq);
				requestFire = false;
			}
			else {
				requestFire = true;
			}
		};
	}
	
});
