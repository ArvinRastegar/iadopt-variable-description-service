"""What a request may do: the access policy.

``policy`` holds the pure decision, ``state`` builds a request's access state from the
database, ``dependencies`` guards each route with one capability, and ``admission`` decides
again for a decomposition under the daily limit and reserves its use.
"""
