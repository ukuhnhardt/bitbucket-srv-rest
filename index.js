var RSVP = require('rsvp')
var request = require('request')
var child_process = require('child_process')
var Q = require('q')
var _ = require('underscore')

/*
 * Request callback that settles the promise on every outcome, so a failed request can't throw inside
 * the callback and leave the promise pending. Rejections are Errors with method, url, status and a
 * body excerpt.
 *   json       - parse a string body
 *   anyStatus  - resolve on any HTTP status (only transport errors reject)
 *   okStatuses - HTTP error statuses to resolve on anyway, e.g. 409 for "already exists"
 *   validate   - (body) => error message, or falsy if the body is fine
 *   result     - (body, res) => resolved value, defaults to the body
 *   rejectWith - (body, res) => rejection value for HTTP status and validation failures, for callers
 *                that depend on a method's established rejection value (the RestError is logged instead)
 */
function respond (label, resolve, reject, opts = {}) {
  return function (err, res, body) {
    const fail = (reason, cause) => reject(restError(label, reason, this, res, body, cause))
    const failHttp = reason => {
      if (!opts.rejectWith) return fail(reason)
      console.error(restError(label, reason, this, res, body).message)
      reject(opts.rejectWith(body, res))
    }
    if (err) return fail(`request failed: ${err.message}`, err)
    if (!opts.anyStatus && res.statusCode >= 400 && !(opts.okStatuses || []).includes(res.statusCode)) {
      return failHttp(`HTTP ${res.statusCode}`)
    }
    if (opts.json && typeof body === 'string') {
      try {
        body = JSON.parse(body)
      } catch (e) {
        return fail(`invalid JSON response (HTTP ${res.statusCode}): ${e.message}`, e)
      }
    }
    const invalid = opts.validate && opts.validate(body)
    if (invalid) return failHttp(`${invalid} (HTTP ${res.statusCode})`)
    resolve(opts.result ? opts.result(body, res) : body)
  }
}

function restError (label, reason, req, res, body, cause) {
  const method = req && req.method
  const url = req && req.uri ? req.uri.href.replace(/(password=)[^&]*/gi, '$1***') : undefined
  let excerpt = typeof body === 'string' ? body : JSON.stringify(body)
  if (excerpt && excerpt.length > 500) excerpt = excerpt.substring(0, 500) + '...'
  const error = new Error(`${label}: ${method} ${url} ${reason}${excerpt ? ' - ' + excerpt : ''}`)
  error.name = 'RestError'
  error.method = method
  error.url = url
  error.status = res ? res.statusCode : undefined
  error.body = body
  if (cause) error.cause = cause
  return error
}

const ANY_STATUS = { anyStatus: true }
const ANY_STATUS_JSON = { anyStatus: true, json: true }
const ANY_STATUS_VOID = { anyStatus: true, result: () => undefined }
const VOID = { result: () => undefined }
const bodyErrors = body => body && body.errors && 'errors in response'
// established rejection values: the response's errors array, or the bare HTTP status
const rejectWithErrors = body => body.errors
const rejectWithStatus = (body, res) => res.statusCode

var BitbucketRest = function (opts) {
  this.baseUrl = opts.baseUrl
  this.gitBaseUrl = opts.gitBaseUrl
}

BitbucketRest.prototype.asUser = function (userName, password) {
  this.auth = { userName, password }
  return this
}

BitbucketRest.prototype.getAuth = function () {
  var userName = this.auth ? this.auth.userName : 'admin'
  var pw = this.auth ? this.auth.password : 'admin'
  // console.log('getAuth', [userName, pw])
  return [userName, pw]
}

BitbucketRest.prototype.createProject = function (key, name) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    var uri = self.baseUrl + '/rest/api/1.0/projects'
    console.log('create project', uri)
    request.post(uri, function (err, res, data) {
      // succeed
      resolve(data)
    }).json({
      'key': key,
      'name': name,
      'description': `A Test Project named ${name}.`,
    }).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.getProject = function (projectKey) {
  const self = this
  return new RSVP.Promise((resolve, reject) => {
    request.get(self.baseUrl + '/rest/api/1.0/projects/' + projectKey + '?limit=1000',
      respond('getProject', resolve, reject, ANY_STATUS_JSON)
    ).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.getRepos = function (projectKey) {
  const self = this
  return new RSVP.Promise((resolve, reject) => {
    request.get(self.baseUrl + '/rest/api/1.0/projects/' + projectKey + '/repos?limit=1000',
      respond('getRepos', resolve, reject, ANY_STATUS_JSON)
    ).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.getRepo = function (projectKey, repoSlug) {
  const self = this
  return new RSVP.Promise((resolve, reject) => {
    request.get(self.baseUrl + '/rest/api/1.0/projects/' + projectKey + '/repos/' + repoSlug,
      respond('getRepo', resolve, reject, ANY_STATUS_JSON)
    ).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.createRepository = function (projectKey, repoName, repoZipPath) {
  var self = this
  repoZipPath = repoZipPath || 'src/test/repo.tgz'
  const repoPath = repoZipPath.substr(0, repoZipPath.lastIndexOf('.'))
  return new RSVP.Promise(function (resolve, reject) {
    request.post(self.baseUrl + '/rest/api/1.0/projects/' + projectKey + '/repos', function (err, res, data) {
      // console.log('Created Repository', data);
      console.log('Pushing data from', repoZipPath, repoPath)
      child_process.exec(`rm -Rf ${repoPath} ; ` +
        `tar -zxf ${repoZipPath} ${repoPath} ; ` +
        `cd ${repoPath} ; ` +
        'git remote rm origin ; ' +
        `git remote add origin '${self.gitBaseUrl}/scm/${projectKey}/${repoName}.git' ; ` +
        'git push origin --all',
        function (err, stdout, stderr) {
          if (err) {
            console.error(err)
            reject(err)
          }
          console.log({ stdout, stderr })
          resolve(data) // done
        })
    }).json({
      'name': repoName,
      'scmId': 'git',
      'forkable': true,
    }).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.updateRepoDefaultBranch = function (projectKey, repoSlug, defaultBranchId) {
  const self = this
  return new Promise((resolve, reject) => {
    request.put(`${self.baseUrl}/rest/api/latest/projects/${projectKey}/repos/${repoSlug}/default-branch`,
      respond('updateRepoDefaultBranch', resolve, reject, { ...VOID, rejectWith: rejectWithStatus })
    )
      .json({
        id: defaultBranchId
      })
      .auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.fork = function (projectKey, repoName, forkName, user) {
  var self = this
  user = user || {
    name: 'admin',
    password: 'admin',
  }
  var deferred = Q.defer()
  console.log('forking', repoName, 'to', forkName)
  request.post(self.baseUrl + '/rest/api/1.0/projects/' + projectKey + '/repos/' + repoName,
    respond('fork', deferred.resolve, deferred.reject, ANY_STATUS)
  ).json({
    'name': forkName,
    'slug': forkName,
    'project': {
      'key': projectKey,
    },
  }).auth(user.name, user.password, true)
  return deferred.promise
}

BitbucketRest.prototype.forkToProject = function (projectKey, repoName, toProjKey, forkName, user) {
  var self = this
  user = user || {
    name: 'admin',
    password: 'admin',
  }
  var deferred = Q.defer()
  console.log(`forking ${projectKey}/${repoName} to' ${toProjKey}/${forkName}`)
  request.post(self.baseUrl + '/rest/api/1.0/projects/' + projectKey + '/repos/' + repoName,
    respond('forkToProject', deferred.resolve, deferred.reject, ANY_STATUS)
  ).json({
    'name': forkName,
    'slug': forkName,
    'project': {
      'key': toProjKey,
    },
  }).auth(user.name, user.password, true)
  return deferred.promise
}

BitbucketRest.prototype.createPrivateFork = function (projectKey, repoName, forkName, user) {
  var self = this
  user = user || {
    name: 'admin',
    password: 'admin',
  }
  return new RSVP.Promise(function (resolve, reject) {
    request.post(self.baseUrl + '/rest/api/1.0/projects/' + projectKey + '/repos/' + repoName,
      respond('createPrivateFork', resolve, reject, ANY_STATUS_VOID)
    ).json({
      'name': forkName,
      'slug': forkName,
    }).auth(user.name, user.password, true)
  })
}

BitbucketRest.prototype.deletePrivateFork = function (projKey, repo) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.del(self.baseUrl + '/rest/api/1.0/projects/' + projKey + '/repos/' + repo, function (err, res, data) {
      console.log('Deleted Repository', projKey, repo)
      resolve() // done
    }).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.getForks = function (projectKey, repoName) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.get(self.baseUrl + '/rest/api/1.0/projects/' + projectKey + '/repos/' + repoName + '/forks',
      respond('getForks', resolve, reject, ANY_STATUS_JSON)
    ).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.searchGroups = function (projId = '', repoId = '', searchFilter = '') {
  const self = this
  const urlParams = ['permission.1=LICENSED_USER']
  urlParams.push(`permission.2=${repoId ? 'REPO_READ' : 'PROJECT_READ'}`)
  urlParams.push(`permission.2.${repoId ? 'repositoryId=' + repoId : 'projectId=' + projId}`)
  urlParams.push(`filter=${searchFilter}`)
  urlParams.push('source.app.key=com.izymes.workzone')
  urlParams.push('start=0')
  const groupsUrl = self.baseUrl + '/rest/api/latest/groups?' + urlParams.join('&')
  console.log('searching groups', groupsUrl)
  return new Promise((resolve, reject) => request
    .get(groupsUrl, respond('searchGroups', resolve, reject, ANY_STATUS_JSON))
    .auth(...self.getAuth(), true),
  )
}

// LICENSED_USER, PROJECT_CREATE, ADMIN, SYS_ADMIN
BitbucketRest.prototype.setGlobalGroupPermission = function (permission = 'LICENSED_USER', group) {
  var self = this
  return new Promise((resolve, reject) => {
    request.put(`${self.baseUrl}/rest/api/1.0/admin/permissions/groups?permission=${permission}&name=${group}`,
      respond('setGlobalGroupPermission', resolve, reject, { ...VOID, rejectWith: rejectWithStatus })
    ).auth(...self.getAuth(), true)
  })

}

BitbucketRest.prototype.setRepositoryGroupPermissions = function (projKey, repoSlug, group, permission) {
  var self = this
  permission = permission || 'REPO_WRITE'
  return new RSVP.Promise(function (resolve, reject) {
    request.put(self.baseUrl + '/rest/api/1.0/projects/' + projKey + '/repos/' + repoSlug + `/permissions/groups?permission=${permission}&name=${group}`, function (err, res, data) {
      console.log(`set repo permissions for group:`, projKey, repoSlug, group, permission)
      respond('setRepositoryGroupPermissions', resolve, reject, ANY_STATUS_VOID).call(this, err, res, data)
    }).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.deleteRepositoryGroupPermissions = function (projKey, repoSlug, group) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.del(self.baseUrl + '/rest/api/1.0/projects/' + projKey + '/repos/' + repoSlug + `/permissions/groups?name=${group}`, function (err, res, data) {
      console.log(`delete repo ${projKey}/${repoSlug} permissions for group ${group}`)
      respond('deleteRepositoryGroupPermissions', resolve, reject, ANY_STATUS_VOID).call(this, err, res, data)
    }).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.setRepositoryUserPermissions = function (projKey, repoName, username, permission) {
  var self = this
  permission = permission || 'REPO_WRITE'
  return new RSVP.Promise(function (resolve, reject) {
    request.put(self.baseUrl + '/rest/api/1.0/projects/' + projKey + '/repos/' + repoName + `/permissions/users?permission=${permission}&name=${username}`, function (err, res, data) {
      console.log('set repo write permissions for', projKey, repoName, username, permission)
      respond('setRepositoryUserPermissions', resolve, reject, ANY_STATUS_VOID).call(this, err, res, data)
    }).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.setProjectGroupPermissions = function (projKey, group, permission) {
  var self = this
  permission = permission || 'PROJECT_WRITE'
  return new RSVP.Promise(function (resolve, reject) {
    request.put(self.baseUrl + '/rest/api/1.0/projects/' + projKey + `/permissions/groups?permission=${permission}&name=${group}`, function (err, res, data) {
      console.log('set project write permissions for', projKey, group, permission)
      respond('setProjectGroupPermissions', resolve, reject, ANY_STATUS_VOID).call(this, err, res, data)
    }).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.setProjectUserPermissions = function (projKey, username, permission) {
  var self = this
  permission = permission || 'PROJECT_WRITE'
  return new RSVP.Promise(function (resolve, reject) {
    request.put(self.baseUrl + '/rest/api/1.0/projects/' + projKey + `/permissions/users?permission=${permission}&name=${username}`, function (err, res, data) {
      console.log('set project write permissions for', projKey, username, permission)
      respond('setProjectUserPermissions', resolve, reject, ANY_STATUS_VOID).call(this, err, res, data)
    }).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.createUser = function (user) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.post(self.baseUrl + '/rest/api/1.0/admin/users?' +
      'name=' + encodeURIComponent(user.name) +
      '&password=' + encodeURIComponent(user.password) +
      '&displayName=' + encodeURIComponent(user.displayName) +
      '&emailAddress=' + encodeURIComponent(user.emailAddress),
      // 409: the user already exists
      respond('createUser', resolve, reject, { okStatuses: [409] })
    ).json({}).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.deleteUser = function (user) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.del(self.baseUrl + '/rest/api/1.0/admin/users?' +
      'name=' + user.name,
      respond('deleteUser', resolve, reject, ANY_STATUS_VOID)
    ).json({}).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.getUsers = function (filter) {
  const self = this
  return new Promise((resolve, reject) => {
    request.get(self.baseUrl + '/rest/api/1.0/admin/users?filter=' + filter,
      respond('getUsers', resolve, reject, ANY_STATUS)
    )
      .auth(...self.getAuth(), true)
  })
}

/**
 *
 * @param user - user name
 * @param groups -  array of group names
 * @returns {RSVP.Promise}
 */
BitbucketRest.prototype.addUserGroups = function (user, groups) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    // console.log(`adding ${user} to ${groups}`)
    request.post(self.baseUrl + '/rest/api/1.0/admin/users/add-groups',
      respond('addUserGroups', resolve, reject, ANY_STATUS_VOID)
    ).json({
      'user': user,
      'groups': groups,
    }).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.createGroup = function (name) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.post(self.baseUrl + '/rest/api/1.0/admin/groups?name=' + name,
      respond('createGroup', resolve, reject, ANY_STATUS_VOID)
    ).json({}).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.deleteGroup = function (name) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.del(self.baseUrl + '/rest/api/1.0/admin/groups?name=' + name,
      respond('deleteGroup', resolve, reject, ANY_STATUS_VOID)
    ).json({}).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.deleteProject = function (projectKey) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.del(self.baseUrl + '/rest/api/1.0/projects/' + projectKey, function (err, res, data) {
      console.log('Deleted Project', projectKey, data)
      resolve() //done
    }).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.deleteRepository = function (projKey, repo) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.del(self.baseUrl + '/rest/api/1.0/projects/' + projKey + '/repos/' + repo,
      respond('deleteRepository', resolve, reject, {
        anyStatus: true,
        result: data => console.log('Deleted Repository', data),
      })
    ).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.moveRepository = function (projKey, repo, newProjKey, newRepoName) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.put(self.baseUrl + '/rest/api/1.0/projects/' + projKey + '/repos/' + repo, function (err, res, data) {
      console.log('Moved Repository to', newProjKey, newRepoName)
      resolve() // done
    }).json({
      'name': newRepoName,
      'project': {
        'key': newProjKey,
      },
    }).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.approvePullRequest = function (projKey, repo, prId, userName, pw) {
  var self = this
  pw = pw || userName
  return this.updatePullRequestStatus(projKey, repo, prId, 'APPROVED', userName, pw)
}

BitbucketRest.prototype.updatePullRequestStatus = function (projKey, repo, prId, status, userName, pw) {
  var self = this
  pw = pw || userName
  status = status || 'APPROVED'
  return new RSVP.Promise(function (resolve, reject) {
    request.put(self.baseUrl + '/rest/api/latest/projects/' + projKey + '/repos/' + repo + '/pull-requests/' + prId + '/participants/' + userName,
      respond('updatePullRequestStatus', resolve, reject, {
        anyStatus: true,
        validate: bodyErrors,
        rejectWith: rejectWithErrors,
        result: () => console.log('updatePullRequestStatus: PR', prId, status, 'by', userName),
      })
    ).json({ status: status }).auth(userName, pw, true)
  })
}

BitbucketRest.prototype.needsWorkPullRequest = function (projKey, repo, prId, userName, userPwd) {
  userPwd = userPwd || userName
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.put(self.baseUrl + '/rest/api/latest/projects/' + projKey + '/repos/' + repo + '/pull-requests/' + prId + '/participants/' + userName,
      respond('needsWorkPullRequest', resolve, reject, ANY_STATUS_VOID)
    ).json({
      'status': 'NEEDS_WORK',
    }).auth(userName, userPwd, true)
  })
}

BitbucketRest.prototype.deletePullRequest = function (projKey, repoSlug, prId, version, asUserOpt, asUserPwdOpt) {
  asUserOpt = asUserOpt || this.getAuth()[0]
  asUserPwdOpt = asUserPwdOpt || this.getAuth()[1]
  var self = this
  return new Promise((resolve, reject) => {
    request.del(self.baseUrl + '/rest/api/1.0/projects/' + projKey + '/repos/' + repoSlug + '/pull-requests/' + prId,
      respond('deletePullRequest', resolve, reject, { ...VOID, rejectWith: rejectWithStatus })
    )
      .json({
        version: version
      })
      .auth(asUserOpt, asUserPwdOpt, true)
  })
}
// this is done with Q promise
BitbucketRest.prototype.createPR = function (projKey, fromRepo, fromRef, toRepo, toRef, fromProjKeyOpt, asUserOpt, asUserPwdOpt, options) {
  var title = options && options.title ?
    options.title : 'Test PR'
  var desc = options && options.desc ?
    options.desc : 'Test description'
  var reviewers = options && options.reviewers ?
    options.reviewers : []
  asUserOpt = asUserOpt || this.getAuth()[0]
  asUserPwdOpt = asUserPwdOpt || this.getAuth()[1]
  var fromProjKey = fromProjKeyOpt || projKey
  var self = this
  var deferred = Q.defer()
  request.post(self.baseUrl + '/rest/api/1.0/projects/' + projKey + '/repos/' + toRepo + '/pull-requests',
    respond('createPR', deferred.resolve, deferred.reject, {
      anyStatus: true,
      validate: data => !(data && data.id) && 'no pull request in response',
      rejectWith: data => data,
    })
  ).json({
    'title': title,
    'description': desc,
    'state': 'OPEN',
    'open': true,
    'closed': false,
    'fromRef': {
      'id': fromRef,
      'repository': {
        'slug': fromRepo,
        'name': null,
        'project': {
          'key': fromProjKey,
        },
      },
    },
    'toRef': {
      'id': toRef,
      'repository': {
        'slug': toRepo,
        'name': null,
        'project': {
          'key': projKey,
        },
      },
    },
    'reviewers': reviewers,
  }).auth(asUserOpt, asUserPwdOpt, true)

  return deferred.promise
}

BitbucketRest.prototype.getPullRequestActivities = function (projKey, repoSlug, id) {
  const self = this
  return new Promise((resolve, reject) => {
    request.get(self.baseUrl + '/rest/api/1.0/projects/' + projKey + '/repos/' + repoSlug + '/pull-requests/' + id + '/activities',
      respond('getPullRequestActivities', resolve, reject, { anyStatus: true, json: true, validate: bodyErrors })
    ).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.commentPullRequest = function (projKey, repoSlug, id, text, userName, userPassword, severity) {
  var self = this
  userName = userName || 'admin'
  userPassword = userPassword || 'admin'
  severity = severity || 'NORMAL'
  return new RSVP.Promise(function (resolve, reject) {
    console.log('comment PR', id, 'by user', userName)
    request.post(self.baseUrl + '/rest/api/1.0/projects/' + projKey + '/repos/' + repoSlug + '/pull-requests/' + id + '/comments',
      respond('commentPullRequest', resolve, reject, {
        anyStatus: true,
        validate: bodyErrors,
        result: data => {
          const { id, severity, state } = data
          console.log('PR commented resp', { id, severity, state })
          return data
        },
      })
    ).json({
      text: text,
      severity: severity,
    }).auth(userName, userPassword, true)
  })
}

BitbucketRest.prototype.updatePullRequestComment = function (commentId, version, pullRequestId, projKey,
  repoSlug, severity, state, userName, userPassword) {
  var self = this
  userName = userName || 'admin'
  userPassword = userPassword || 'admin'
  severity = severity || 'NORMAL'
  state = state || 'OPEN'
  return new Promise((resolve, reject) => {
    request.put(`${self.baseUrl}/rest/api/1.0/projects/${projKey}/repos/${repoSlug}/pull-requests/${pullRequestId}/comments/${commentId}`,
      respond('updatePullRequestComment', resolve, reject, {
        anyStatus: true,
        validate: bodyErrors,
        result: data => {
          const { id, severity, state } = data
          console.log(`PR ${pullRequestId} comment updated resp`, { id, severity, state, userName })
          return data
        },
      })
    ).json({
      severity, state, version,
    }).auth(userName, userPassword, true)
  })
}

BitbucketRest.prototype.updatePullRequest = function (id, version, projKey, fromRepo, reviewers, toRef, otherOpts) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    var users = _.map(reviewers, function (name) {
      return {
        user: {
          name: name,
        },
      }
    })
    console.log('updating PR', id, 'version', version, 'users', users, 'options', otherOpts)
    var data = {
      'title': otherOpts && otherOpts.title || 'Test PR',
      'description': otherOpts && otherOpts.description || 'test description',
      'reviewers': users,
      'version': version,
    }
    if (toRef) {
      data = _.extend(data, {
        toRef: toRef,
      })
    }
    request.put(self.baseUrl + '/rest/api/1.0/projects/' + projKey + '/repos/' + fromRepo + '/pull-requests/' + id,
      respond('updatePullRequest', resolve, reject, {
        anyStatus: true,
        validate: bodyErrors,
        result: data => {
          console.log('PR updated', data.id)
          return data
        },
      })
    ).json(data).auth(...self.getAuth(), true)

  })
}

BitbucketRest.prototype.getPullRequests = function (prjKey, repoSlug, urlParams) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.get(self.baseUrl + '/rest/api/1.0/projects/' + prjKey + '/repos/' + repoSlug + '/pull-requests?' + urlParams,
      respond('getPullRequests', resolve, reject, ANY_STATUS_JSON)
    ).auth(...self.getAuth(), true)

  })
}

BitbucketRest.prototype.getPullRequest = function (prjKey, repoSlug, id, action) {
  var self = this
  action = action || ''
  return new RSVP.Promise(function (resolve, reject) {
    request.get(self.baseUrl + '/rest/api/1.0/projects/' + prjKey + '/repos/' + repoSlug + '/pull-requests/' + id + '/' + action,
      respond('getPullRequest', resolve, reject, ANY_STATUS_JSON)
    ).auth(...self.getAuth(), true)

  })
}

BitbucketRest.prototype.getPullRequestStatus = function (prjKey, repoSlug, id, asUser) {
  var self = this
  var action = 'merge'
  asUser = asUser || ['admin', 'admin']
  return new RSVP.Promise(function (resolve, reject) {
    request.get(self.baseUrl + '/rest/api/1.0/projects/' + prjKey + '/repos/' + repoSlug + '/pull-requests/' + id + '/' + action,
      respond('getPullRequestStatus', resolve, reject, ANY_STATUS_JSON)
    ).auth(...asUser, true)

  })
}

BitbucketRest.prototype.mergePullRequest = function (prjKey, repoSlug, id, version, userName, pwd) {
  var self = this
  userName = userName || 'admin'
  pwd = pwd || 'admin'
  return new RSVP.Promise(function (resolve, reject) {
    const url = `${self.baseUrl}/rest/api/1.0/projects/${prjKey}/repos/${repoSlug}/pull-requests/${id}/merge?version=${version}`
    const headers = {
      'X-Atlassian-Token': 'no-check',
    }
    request.post({
      url,
      headers,
    }, respond('mergePullRequest', resolve, reject, ANY_STATUS_JSON)).auth(userName, pwd, true)

  })
}

BitbucketRest.prototype.setBranchPermissions = function (prjKey, repoSlug, ref, users, groups) {
  users = users || []
  groups = groups || []
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.post(self.baseUrl + '/rest/branch-permissions/1.0/projects/' + prjKey + '/repos/' + repoSlug + '/restricted', function (err, res, data) {
      console.log('Restricted branch', data)
      resolve()
    })
      .json({
        'type': 'BRANCH',
        'value': ref,
        'users': users,
        'groups': groups,
      })
      .auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.getBranches = function (prjKey, repoSlug) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.get(self.baseUrl + '/rest/api/1.0/projects/' + prjKey + '/repos/' + repoSlug + '/branches',
      respond('getBranches', resolve, reject, ANY_STATUS_JSON)
    ).auth(...self.getAuth(), true)
  })
}

// result = SUCCESSFUL or FAILED or INPROGRESS
BitbucketRest.prototype.sendBuildResult = function (latestFromChangeset, key, result) {
  key = key || 'REPO-MASTER-' + new Date().getTime()
  result = result || 'SUCCESSFUL'
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.post(self.baseUrl + '/rest/build-status/1.0/commits/' + latestFromChangeset, function (err, res, data) {
      console.log('build result sent', result, "response", data)
      respond('sendBuildResult', resolve, reject, { ...ANY_STATUS_VOID, validate: bodyErrors, rejectWith: rejectWithErrors })
        .call(this, err, res, data)
    }).json({
      'state': result,
      // this is just bla bla
      'key': key,
      'name': key + '-42',
      'url': 'https://bamboo.example.com/browse/REPO-MASTER-42',
      'description': 'Changes by John Doe',
    }).auth(...self.getAuth(), true)
  })
}

// result = SUCCESSFUL or FAILED or INPROGRESS
BitbucketRest.prototype.sendBambooBuildResult = function (projKey, repoSlug, ref, latestFromChangeset, key, state, options) {
  key = key || 'REPO-MASTER-' + new Date().getTime()
  state = state || 'SUCCESSFUL'
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.post(self.baseUrl + `/rest/api/1.0/projects/${projKey}/repos/${repoSlug}/commits/${latestFromChangeset}/builds`, function (err, res, data) {
      console.log('build result sent', ref, state, options, "response", data)
      respond('sendBambooBuildResult', resolve, reject, { ...ANY_STATUS_VOID, validate: bodyErrors, rejectWith: rejectWithErrors })
        .call(this, err, res, data)
    }).json({
      ...options,
      'state': state,
      // this is just bla bla
      'key': key,
      'name': key + '-42',
      'ref': ref,
      'url': 'https://bamboo.example.com/browse/REPO-MASTER-42',
      'description': 'Changes by John Doe',
    }).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.setReviewerGroup = function (projKey, repoSlug = '', reviewerGroup) {
  var self = this
  const url = self.baseUrl + `/rest/api/latest/projects/${projKey}${repoSlug ? '/repos/' + repoSlug : ''}/settings/reviewer-groups`
  return new Promise((resolve, reject) => request
    .post(url, respond('setReviewerGroup', resolve, reject, ANY_STATUS))
    .json(reviewerGroup)
    .auth(...self.getAuth(), true),
  )
}

BitbucketRest.prototype.getReviewerGroups = function (projKey, repoSlug = '') {
  var self = this
  const url = self.baseUrl + `/rest/api/latest/projects/${projKey}${repoSlug ? '/repos/' + repoSlug : ''}/settings/reviewer-groups`
  return new Promise((resolve, reject) => request
    .get(url, respond('getReviewerGroups', resolve, reject, ANY_STATUS))
    .auth(...self.getAuth(), true),
  )
}

BitbucketRest.prototype.pullRequestSettings = function (projKey, repo, settings) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.post(self.baseUrl + '/rest/api/latest/projects/' + projKey + '/repos/' + repo + '/settings/pull-requests',
      respond('pullRequestSettings', resolve, reject, ANY_STATUS)
    ).json(settings).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.getPullRequestSettings = function (projKey, repo) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.get(self.baseUrl + '/rest/api/latest/projects/' + projKey + '/repos/' + repo + '/settings/pull-requests',
      respond('getPullRequestSettings', resolve, reject, ANY_STATUS)
    ).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.getCommits = function (projKey, repo) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.get(self.baseUrl + '/rest/api/latest/projects/' + projKey + '/repos/' + repo + '/commits',
      respond('getCommits', resolve, reject, ANY_STATUS_JSON)
    ).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.addComment = function (projKey, repoSlug, prId, comment) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.post(self.baseUrl + '/rest/api/latest/projects/' + projKey + '/repos/' + repoSlug + '/pull-requests/' + prId + '/comments',
      respond('addComment', resolve, reject, ANY_STATUS)
    ).json({
      'text': comment,
    }).auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.addTask = function (anchorId, taskText) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.post(self.baseUrl + '/rest/api/latest/tasks',
      respond('addTask', resolve, reject, ANY_STATUS)
    ).json({
      'anchor': {
        'id': anchorId,
        'type': 'COMMENT',
      },
      'text': taskText,
    })
      .auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.completeTask = function (taskId) {
  var self = this
  return new RSVP.Promise(function (resolve, reject) {
    request.put(self.baseUrl + '/rest/api/latest/tasks/' + taskId,
      respond('completeTask', resolve, reject, ANY_STATUS)
    ).json({
      'id': taskId,
      'state': 'RESOLVED',
    })
      .auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.setMailServer = function (hostname, port, senderddress) {
  const self = this
  return new Promise((resolve, reject) => {
    request.put(`${self.baseUrl}/rest/api/1.0/admin/mail-server`, respond('setMailServer', resolve, reject, { rejectWith: rejectWithStatus }))
      .json({ hostname, port, 'sender-address': senderddress })
      .auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.deleteMailServer = function () {
  const self = this
  return new Promise((resolve, reject) => {
    request.del(`${self.baseUrl}/rest/api/1.0/admin/mail-server`, respond('deleteMailServer', resolve, reject, { ...VOID, rejectWith: rejectWithStatus }))
      .auth(...self.getAuth(), true)
  })
}

BitbucketRest.prototype.getUser = function (username) {
  const self = this
  return new Promise((resolve, reject) => {
    request.get(`${self.baseUrl}/rest/api/1.0/users/${username}`, respond('getUser', resolve, reject, { json: true, rejectWith: rejectWithStatus }))
      .auth(...self.getAuth(), true)
  })
}

module.exports = BitbucketRest
