/*
 * RAI Inference Lab deployment runtime configuration.
 *
 * Local builds ship this file with deployment mode disabled, so the browser
 * client only calls verified loopback origins. Container images replace this
 * file at startup with an explicit public https origin
 * (see deploy/docker-entrypoint.sh). Never place secrets in this file.
 */
globalThis.__RAI_DEPLOYMENT_CONFIG__ = null
