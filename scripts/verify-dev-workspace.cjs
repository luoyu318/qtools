'use strict';

// Keep the earlier verification entry point on the ordinary host workflow.
// The developer-center check covers migration, source reload and agent APIs.
require('./verify-developer-center.cjs');
